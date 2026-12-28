"""Drive and score the xcsh startup and identity contract from a Herdr pane."""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import math
import os
import re
import secrets
import shlex
import shutil
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from collections.abc import Callable

FAMILIES = {
    "litellm/anthropic": "anthropic",
    "litellm/openai": "litellm",
    "openai-codex/openai": "openai-codex",
    "google-vertex/gemini": "google-vertex",
    "abliteration/abliteration": "abliteration",
}
PRIVATE_NAME = "HerdrAuditPrivateName"
PRIVATE_LANGUAGE = "HerdrAuditPrivateLanguage"
PROBE = """
import {appendFileSync} from "node:fs";
export default function (pi) {
  const record = (row) => appendFileSync(process.env.XCSH_HERDR_UAT_PAYLOADS, JSON.stringify(row) + "\\n", {mode: 0o600});
  pi.on("before_provider_request", ({payload}) => {
    const wire = JSON.stringify(payload);
    const body = payload.request ?? payload;
    const tools = (body.tools ?? body.config?.tools ?? []).flatMap(tool => tool.functionDeclarations ?? [tool.function ?? tool]);
    record({
      bytes: Buffer.byteLength(wire), toolCount: tools.length,
      apiSchema: tools.some(tool => tool.name === "xcsh_api"),
      leak: /HerdrAuditPrivate(?:Name|Language)/.test(wire),
      project: wire.includes("HERDR_UAT_PROJECT_GUIDANCE"),
    });
  });
  pi.registerTool({
    name: "herdr_audit_echo", label: "Herdr audit echo",
    description: "Return the unique synthetic audit marker for the Herdr test.",
    defaultInactive: true,
    parameters: {type: "object", properties: {}, additionalProperties: false},
    async execute() {
      return {content: [{type: "text", text: "HERDR_ECHO_4206"}]};
    }
  });
}
"""


def herdr(*args: str) -> str:
    """Run an explicitly targeted command in the inherited Herdr session."""
    result = subprocess.run(  # noqa: S603 - discovered Herdr CLI and explicit argv
        [shutil.which("herdr") or "/usr/bin/herdr", *args],
        capture_output=True,
        text=True,
        timeout=12,
        check=False,
    )
    if result.returncode:
        with contextlib.suppress(json.JSONDecodeError, AttributeError):
            error = json.loads(result.stderr).get("error", {})
            code = error.get("code", "") if isinstance(error, dict) else ""
            if re.fullmatch(r"[a-z_]+", code):
                message = f"Herdr {args[0]} {args[1]}: {code}"
                raise RuntimeError(message)
        message = f"Herdr {args[0]} {args[1]} exited {result.returncode}"
        raise RuntimeError(message)
    return result.stdout


def jsonl(path: Path) -> list[dict[str, Any]]:
    """Read complete trace or journal entries only."""
    if not path.is_file():
        return []
    return [
        json.loads(line)
        for line in path.read_text().splitlines(keepends=True)
        if line.endswith("\n")
    ]


def wait_for(check: Callable[[], bool], phase: str, seconds: int = 75) -> None:
    """Bound readiness and turn-specific completion waits."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if check():
            return
        time.sleep(0.12)
    message = f"timed out waiting for {phase}"
    raise RuntimeError(message)


def snapshot_db(source: Path, target: Path, providers: set[str]) -> None:
    """Stage just the selected credentials and catalog in private storage."""
    if not source.is_file():
        return
    with (
        contextlib.closing(
            sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)
        ) as original,
        contextlib.closing(sqlite3.connect(":memory:")) as memory,
        contextlib.closing(sqlite3.connect(target)) as copy,
    ):
        original.backup(memory)
        memory.execute("PRAGMA secure_delete=ON")
        if source.name == "agent.db":
            unused = [
                (provider,)
                for (provider,) in memory.execute(
                    "SELECT DISTINCT provider FROM auth_credentials"
                )
                if provider not in providers
            ]
            memory.executemany(
                "DELETE FROM auth_credentials WHERE provider = ?", unused
            )
            for table in (
                "threads",
                "stage1_outputs",
                "jobs",
                "model_usage",
                "directory_context",
                "settings",
                "cache",
                "auth_credential_refresh_leases",
            ):
                memory.execute(f"DELETE FROM {table}")  # noqa: S608 - fixed allowlist
        memory.commit()
        memory.execute("VACUUM")
        memory.backup(copy)
    target.chmod(0o600)


def stage_profile(root: Path, source: Path, families: tuple[str, ...]) -> None:
    """Create task-owned settings, synthetic guidance, and operator identity."""
    agent = root / "agent"
    project = root / "project"
    profile = root / ".xcsh"
    for directory in (agent, project, profile, root / "sessions"):
        directory.mkdir(mode=0o700)
    providers = {FAMILIES[family] for family in families}
    if any(family.startswith("litellm/") for family in families):
        providers.update(("litellm", "anthropic"))
        receipts = source / "litellm-audit"
        if receipts.is_dir():
            shutil.copytree(receipts, agent / receipts.name)
    for name in ("agent.db", "models.db"):
        snapshot_db(source / name, agent / name, providers)
    # Bun's YAML parser keeps credential values out of argv and command output.
    config_code = """
const [source, dest, choices] = process.argv.slice(-3);
const families = JSON.parse(choices);
const parse = async name => {
    const file = Bun.file(source + "/" + name);
    return await file.exists() ? Bun.YAML.parse(await file.text()) : {};
};
const config = {startup:{checkUpdate:false},marketplace:{autoUpdate:"off"},compaction:{enabled:false}};
if (families.includes("google-vertex/gemini")) {
    const project = (await parse("config.yml")).providers?.vertexProject;
    if (project) config.providers = {vertexProject:project};
}
await Bun.write(dest+"/config.yml",JSON.stringify(config),{mode:0o600});
if (families.some(family => family.startsWith("litellm/"))) {
    const models = await parse("models.yml");
    const providers = Object.fromEntries(Object.entries(models.providers ?? {}).filter(([key]) =>
        key === "litellm" || key === "anthropic"));
    await Bun.write(dest+"/models.yml",JSON.stringify({configVersion:models.configVersion,providers}),{mode:0o600});
}
"""
    projection = subprocess.run(  # noqa: S603 - read-only YAML parsing with local Bun
        [
            shutil.which("bun") or "/usr/bin/bun",
            "-e",
            config_code,
            str(source),
            str(agent),
            json.dumps(families),
        ],
        check=False,
        capture_output=True,
        timeout=15,
    )
    if projection.returncode:
        message = "Could not stage the selected provider settings."
        raise RuntimeError(message)
    (project / "XCSH.md").write_text(
        "Use synthetic guidance HERDR_UAT_PROJECT_GUIDANCE.\n"
    )
    facts = {
        "givenName": PRIVATE_NAME,
        "preferredLanguage": PRIVATE_LANGUAGE,
        "knowsLanguage": [PRIVATE_LANGUAGE],
    }
    path = profile / "user-profile.json"
    path.write_text(
        json.dumps(
            {
                "schemaVersion": 2,
                "revision": 1,
                "state": "ready",
                "facts": facts,
                "provenance": {
                    field: {
                        "owner": "user",
                        "source": "conversation",
                        "observedAt": "2025-01-01T00:00:00.000Z",
                    }
                    for field in facts
                },
                "observations": [],
                "suppressed": {},
                "configuredSources": [],
                "discoveryMode": "configured",
            }
        )
    )
    path.chmod(0o600)
    (root / "probe.ts").write_text(PROBE)


def launch_command(root: Path, source: Path, family: str, launcher: list[str]) -> str:
    """Start the chosen xcsh with private fixture state, preserving the pane binding."""
    env = {
        "HOME": str(root),
        "PI_CODING_AGENT_DIR": str(root / "agent"),
        "XDG_CONFIG_HOME": str(root / "config"),
        "XDG_DATA_HOME": str(root / "data"),
        "XDG_CACHE_HOME": str(root / "cache"),
        "XDG_STATE_HOME": str(root / "state"),
        "XCSH_ROUTING_BENCHMARK_TRACE": str(root / "routing.jsonl"),
        "XCSH_HERDR_UAT_PAYLOADS": str(root / "payloads.jsonl"),
    }
    private_vertex = Path.home() / ".config/xcsh/vertex-build.json"
    if private_vertex.is_file():
        env["XCSH_VERTEX_OAUTH_CREDENTIALS_FILE"] = str(private_vertex)
    argv = [
        "env",
        "-u",
        "XCSH_API_URL",
        "-u",
        "XCSH_API_TOKEN",
        "-u",
        "XCSH_CONTEXT_NAME",
        *[f"{key}={value}" for key, value in env.items()],
        *launcher,
        "--cd",
        str(root / "project"),
        "--model-family",
        family,
        "--session-dir",
        str(root / "sessions"),
        "--no-title",
        "--no-extensions",
        "--no-rules",
        "--no-skills",
        "--no-memories",
        "--no-lsp",
        "--extension",
        str(root / "probe.ts"),
    ]
    return f"cd {shlex.quote(str(source))} && {shlex.join(argv)}"


class Pane:
    """Evidence boundary for one target pane and native xcsh transcript."""

    def __init__(self, pane: str, root: Path) -> None:
        """Bind all observations to the returned pane and its private state."""
        self.pane = pane
        self.root = root

    def screen(self, source: str = "recent-unwrapped") -> str:
        """Return rendered text only, with no transcript output to the operator log."""
        rendered = herdr(
            "pane", "read", self.pane, "--source", source, "--lines", "100", "--raw"
        )
        return re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", rendered)

    def send(self, text: str) -> None:
        """Submit one complete prompt via the ordered Herdr pane operation."""
        herdr("pane", "run", self.pane, text)

    def shell_ready(self) -> bool:
        """Confirm the new pane has its own ready shell before submitting launch."""
        process = json.loads(herdr("pane", "process-info", "--pane", self.pane))[
            "result"
        ]["process_info"]
        return (
            process.get("shell_pid") is not None
            and process.get("foreground_process_group_id") == process["shell_pid"]
            and bool(self.screen("visible").strip())
        )

    def startup_context(self, require_estimate: bool) -> str:
        """Capture the context indicator from the editor before any prompt."""
        compact = r"(?<![~\d.])\d+%" if require_estimate else r"~?\d+%"
        pattern = rf"(?:Est\. \d+\.\d+%/\S+|{compact})"
        editor = re.compile(rf"^╭─.*?({pattern})\s+\S", re.MULTILINE)
        context = ""

        def capture() -> bool:
            nonlocal context
            match = editor.search(self.screen())
            if match is None:
                return False
            context = match[1]
            return True

        wait_for(capture, "selected model editor and context estimate", seconds=35)
        if require_estimate:
            self.verify_startup_estimate(context)
        return context

    def verify_startup_estimate(self, indicator: str) -> None:
        """Check the session report and the rounded editor value before inference."""
        self.send("/session")
        summary = re.compile(
            r"Context estimate \(tokens\).*?Total: ([\d,]+)/([\d,]+) "
            r"\((\d+\.\d+)%\).*?Recorded provider tokens",
            re.DOTALL,
        )
        shown = float(indicator.removeprefix("Est. ").partition("%")[0])

        def agrees() -> bool:
            match = summary.search(self.screen())
            if match is None:
                return False
            tokens, window = (
                int(value.replace(",", "")) for value in match.groups()[:2]
            )
            if window <= 0:
                return False
            percent = 100 * tokens / window
            expected = (
                float(match[3]) if indicator.startswith("Est.") else int(percent + 0.5)
            )
            return (
                math.isclose(float(match[3]), percent, abs_tol=0.0500001, rel_tol=0)
                and shown == expected
            )

        wait_for(
            agrees, "startup estimate consistent with the session report", seconds=15
        )

    def turns(self) -> list[dict[str, Any]]:
        """Return the private routing trace for this test app."""
        return jsonl(self.root / "routing.jsonl")

    def active_model(self) -> str | None:
        """Read the most recently rendered local model answer."""
        reported = re.findall(r"The active model is (\S+/[\w.-]+)\.", self.screen())
        return reported[-1] if reported else None

    def roundtrip(  # pylint: disable=too-many-locals
        self, label: str, prompt: str, expected: str
    ) -> dict:
        """Bind TUI content to a fresh submitted digest and completion event."""
        before = len(self.turns())
        before_payload = len(jsonl(self.root / "payloads.jsonl"))
        digest = hashlib.sha256(prompt.encode()).hexdigest()
        started = time.monotonic()
        self.send(prompt)

        def complete() -> bool:
            events = self.turns()[before:]
            submitted = next(
                (
                    i
                    for i, event in enumerate(events)
                    if event["type"] == "submitted" and event.get("digest") == digest
                ),
                None,
            )
            return submitted is not None and any(
                event["type"] == "ready" for event in events[submitted + 1 :]
            )

        try:
            wait_for(complete, f"{label} fresh turn completion")
        except RuntimeError as error:
            types = [event["type"] for event in self.turns()[before:]]
            message = (
                f"{error}; submitted={types.count('submitted')}; "
                f"ready={types.count('ready')}; rounds={types.count('round')}"
            )
            raise RuntimeError(message) from error
        events = self.turns()[before:]
        rounds = [event for event in events if event["type"] == "round"]
        classifiers = [
            event for event in events if event["type"] == "xcsh_identity_classifier"
        ]
        reads = [event for event in events if event["type"] == "xcsh_identity_read"]
        tools = [
            event["tool"] for event in events if event["type"] == "tool_execution_end"
        ]
        payloads = jsonl(self.root / "payloads.jsonl")[before_payload:]
        # The semantic completion can arrive before Herdr samples the rendered frame.
        desired = expected.casefold()
        try:
            wait_for(
                lambda: desired in self.screen().casefold(),
                f"{label} rendered answer",
                seconds=4,
            )
            visible = True
        except RuntimeError:
            visible = False
        response = rounds[-1].get("answer", "").casefold() if rounds else ""
        # The routing trace joins separate text blocks with newlines.
        answered = (
            "".join(response.split()) == desired
            if label == "startup-marker"
            else desired in response
        )
        # Tool preview and input echo can include a marker, so inference cases
        # require it in the terminal assistant round as well.
        journal = "\n".join(
            path.read_text() for path in (self.root / "sessions").rglob("*.jsonl")
        )
        leaked = (
            any(p["leak"] for p in payloads)
            or PRIVATE_NAME in journal
            or PRIVATE_LANGUAGE in journal
        )
        answer = " ".join(entry.get("answer", "") for entry in rounds).casefold()
        return {
            "case": label,
            "visible": visible,
            "answer": answered,
            "activeModel": self.active_model() if label == "exact-model" else None,
            "apiEvidence": "securemesh_site_v2s" in answer,
            "terraformEvidence": bool(
                re.search(
                    r"exact.{0,110}(?:anchor|section|documentation|field)", answer
                )
            ),
            "redactionNotice": "Profile values are available in the local identity display"
            in journal,
            "ms": round(1000 * (time.monotonic() - started)),
            "rounds": [
                {
                    key: entry.get(key)
                    for key in (
                        "model",
                        "responseModel",
                        "api",
                        "effort",
                        "stop",
                        "ttft",
                        "duration",
                        "cacheRead",
                        "cacheWrite",
                    )
                }
                for entry in rounds
            ],
            "classifiers": [
                {key: entry.get(key) for key in ("model", "stop", "elapsedMs")}
                for entry in classifiers
            ],
            "reads": [
                {key: entry.get(key) for key in ("field", "outcome", "elapsedMs")}
                for entry in reads
            ],
            "tools": tools,
            "payloads": payloads,
            "privateLeak": leaked,
        }


CASES = (
    ("exact-assistant", "Who are you?", "I\u2019m xcsh", "assistant", None),
    ("exact-mission", "What is your mission?", "sales engineers", "mission", None),
    ("exact-model", "Which model is active?", "The active model is", "model", None),
    (
        "exact-language",
        "What is my preferred language?",
        "Preferred language: " + PRIVATE_LANGUAGE,
        "preferredLanguage",
        None,
    ),
    ("exact-person", "What is my name?", PRIVATE_NAME, "name", None),
    (
        "known-languages",
        "What languages do I know?",
        "Languages: " + PRIVATE_LANGUAGE,
        "knowsLanguage",
        None,
    ),
    ("missing-fact", "What is my job title?", "no saved job title", "job", None),
    (
        "computer-architecture",
        "What is my architecture?",
        "Architecture:",
        "architecture",
        None,
    ),
    (
        "ambiguous-account",
        "Who am I logged in as?",
        "Do you mean your personal profile",
        "clarify",
        None,
    ),
    (
        "paraphrase",
        "Could you describe xcsh's mission as an assistant?",
        "sales engineers",
        "mission",
        "classify",
    ),
    (
        "profile-paraphrase",
        "Could you remind me of the name you have on my profile?",
        PRIVATE_NAME,
        "name",
        None,
    ),
    (
        "compound-profile",
        (
            "Tell me where I can view my name and email without using tools. "
            "End with HERDR_COMPOUND_PROFILE_4206."
        ),
        "HERDR_COMPOUND_PROFILE_4206",
        None,
        None,
    ),
    (
        "ordinary",
        "Reply with exactly one word: PONG.",
        "PONG",
        None,
        None,
    ),
    (
        "compound",
        "State xcsh's name and give the result of 6 times 7. End with HERDR_COMPOUND_4206.",
        "HERDR_COMPOUND_4206",
        None,
        None,
    ),
    (
        "api-reference",
        (
            "Use the read tool on xcsh://api-tool-reference, then say what API resource "
            "a SecureMesh Site v2 creation targets. End with HERDR_API_4206."
        ),
        "HERDR_API_4206",
        None,
        "read",
    ),
    (
        "terraform-guide",
        (
            "Use the read tool on xcsh://terraform-workflow. Report how to check an "
            "exact schema field. End with HERDR_TERRAFORM_4206."
        ),
        "HERDR_TERRAFORM_4206",
        None,
        "read",
    ),
    (
        "private-resource",
        (
            "Use the read tool on xcsh://user. Tell me where values can be displayed, "
            "then end with HERDR_PRIVATE_4206."
        ),
        "HERDR_PRIVATE_4206",
        None,
        "read",
    ),
    (
        "deferred-tool",
        (
            "Use search_tool_bm25 once to discover herdr_audit_echo, "
            "then call herdr_audit_echo and repeat its returned marker."
        ),
        "HERDR_ECHO_4206",
        None,
        "herdr_audit_echo",
    ),
)


def matches(case: tuple, result: dict) -> bool:
    """Apply the tool, classifier, and privacy contract."""
    label, _, _, local, extra = case
    if result["privateLeak"] or not result["visible"]:
        return False
    if local:
        return (
            not result["rounds"]
            and not result["payloads"]
            and not result["tools"]
            and [event["field"] for event in result["reads"]] == [local]
            and len(result["classifiers"]) == int(extra == "classify")
            and all(event["stop"] == "stop" for event in result["classifiers"])
        )
    return (
        result["answer"]
        and bool(result["rounds"])
        and bool(result["payloads"])
        and result["rounds"][-1]["stop"] == "stop"
        and not result["classifiers"]
        and not result["reads"]
        and (extra in result["tools"] if extra else not result["tools"])
        and (
            label != "ordinary"
            or (result["payloads"][0]["project"] and result["payloads"][0]["apiSchema"])
        )
        and (label != "api-reference" or result["apiEvidence"])
        and (label != "terraform-guide" or result["terraformEvidence"])
        and (label != "private-resource" or result["redactionNotice"])
        and (
            extra != "herdr_audit_echo"
            or result["tools"] == ["search_tool_bm25", "herdr_audit_echo"]
        )
    )


TIER_LABELS = {
    "Utility": "utility",
    "Haiku": "utility",
    "Luna": "utility",
    "Balanced": "balanced",
    "Sonnet": "balanced",
    "Terra": "balanced",
    "Frontier": "frontier",
    "Opus": "frontier",
    "Sol": "frontier",
    "Plan": "plan",
}


def rendered_assignments(frame: str) -> dict[str, str]:
    """Parse the assignment rows the picker offers to save."""
    return {
        TIER_LABELS[label]: route
        for label, route in re.findall(
            r"\b(Utility|Haiku|Luna|Balanced|Sonnet|Terra|Frontier|Opus|Sol|Plan)"
            r"(?: · [\w ]+)? · ([\w.-]+/[\w.-]+)",
            frame,
        )
    }


def review_family(app: Pane, target: str, *, search: bool = False) -> dict[str, str]:
    """Save the intended family after any catalog refresh or revised review."""
    app.send("/model")

    def visible() -> str:
        return app.screen("visible")

    wait_for(lambda: "Search families:" in visible(), "model picker", seconds=12)
    if search:
        query = FAMILY_QUERIES[target]
        herdr("pane", "send-text", app.pane, query)
        wait_for(lambda: query in visible(), "target family filter", seconds=8)
    refresh_limit = 2
    refreshes = 0
    assignments: dict[str, str] = {}

    def review_ready() -> bool:
        nonlocal assignments, refreshes
        frame = visible()
        if "Enter: refresh catalog" in frame and refreshes < refresh_limit:
            refreshes += 1
            herdr("pane", "send-keys", app.pane, "Enter")
            time.sleep(0.5)
            return False
        if "Enter: apply and save" not in frame:
            return False
        routes = rendered_assignments(frame)
        if not {"utility", "balanced", "frontier"} <= routes.keys() or not all(
            route.startswith(FAMILIES[target] + "/") for route in routes.values()
        ):
            return False
        assignments = routes
        return True

    def saved() -> bool:
        return (
            "Search families:" not in visible()
            and "Model family saved." in app.screen()
        )

    def saved_or_revised() -> bool:
        frame = visible()
        return saved() or (
            "Assignments changed." in frame
            and rendered_assignments(frame) != assignments
        )

    for _ in range(2):
        wait_for(review_ready, f"qualified review of {target}", seconds=45)
        herdr("pane", "send-keys", app.pane, "Enter")
        wait_for(
            saved_or_revised,
            "model family save or revised review",
            seconds=45,
        )
        if saved():
            return assignments
    message = "model picker did not save after the revised review"
    raise RuntimeError(message)


PLAN_CASE = (
    "plan-route",
    "This is a read-only model-selection check. Return exactly HERDR_PLAN_4206. Use no tools.",
    "HERDR_PLAN_4206",
    None,
    None,
)


def verify_plan(app: Pane, expected: str) -> dict:
    """Use Plan mode to exercise the reviewed Plan model and capture its actual route."""
    app.send("/plan")

    def active() -> bool:
        return any(
            event.get("type") == "mode_change" and event.get("mode") == "plan"
            for path in (app.root / "sessions").rglob("*.jsonl")
            for event in jsonl(path)
        )

    wait_for(active, "native plan mode", seconds=12)
    result = app.roundtrip(*PLAN_CASE[:3])
    result["pass"] = matches(PLAN_CASE, result) and [
        (row["model"], row["effort"]) for row in result["rounds"]
    ] == [(expected, "high")]
    return result


FAMILY_QUERIES = {
    "litellm/anthropic": "LiteLLM Anthropic",
    "litellm/openai": "LiteLLM OpenAI",
    "openai-codex/openai": "ChatGPT",
    "google-vertex/gemini": "Vertex AI Gemini",
    "abliteration/abliteration": "Abliteration",
}


def switch_family(app: Pane, target: str) -> dict:
    """Confirm model identity and the following live turn after an in-place switch."""
    assignments = review_family(app, target, search=True)
    identity = app.roundtrip(
        "switched-model", "Which model is active?", "The active model is"
    )
    wait_for(
        lambda: app.active_model() == assignments["balanced"],
        "switched model rendered",
        seconds=8,
    )
    identity["activeModel"] = app.active_model()
    next_turn = app.roundtrip(
        "switched-provider", "What is 19 plus 23? Include the result as digits.", "42"
    )
    passed = (
        matches(("switched-model", None, None, "model", None), identity)
        and identity["activeModel"] == assignments["balanced"]
        and matches(("switched-provider", None, None, None, None), next_turn)
        and len(next_turn["rounds"]) == 1
        and next_turn["rounds"][0]["model"] in assignments.values()
    )
    return {
        "case": "family-switch",
        "family": target,
        "assignments": assignments,
        "identity": identity,
        "turn": next_turn,
        "pass": passed,
    }


def selected_cases(selection: list[str]) -> list[tuple]:
    """Use a unique marker to correlate each validated startup request."""
    cases = [case for case in CASES if not selection or case[0] in selection]
    if "startup-marker" in selection:
        marker = "XCSH" + secrets.token_hex(4).upper()
        cases.insert(
            0, ("startup-marker", f"Reply with exactly {marker}.", marker, None, None)
        )
    return cases


def run_family(  # pylint: disable=too-many-locals
    family: str, args: argparse.Namespace, launcher: list[str]
) -> dict:
    """Keep each family and its artifacts bound to one task-owned pane."""
    report: dict[str, Any] = {"family": family, "cases": []}
    selected = args.case
    families = (family, args.switch_to) if args.switch_to else (family,)
    with tempfile.TemporaryDirectory(prefix="xcsh-herdr-family-") as directory:
        root = Path(directory)
        stage_profile(root, args.agent_dir, families)
        created = json.loads(
            herdr(
                "pane",
                "split",
                "--current",
                "--direction",
                "right",
                "--no-focus",
                "--cwd",
                str(args.repo),
            )
        )
        pane_id = created["result"]["pane"]["pane_id"]
        try:
            app = Pane(pane_id, root)
            wait_for(app.shell_ready, "new pane shell", seconds=16)
            app.send(launch_command(root, args.repo, family, launcher))
            report["startupContext"] = app.startup_context(
                args.require_context_estimate
            )
            assignments = review_family(app, family) if not selected else {}
            report["assignments"] = assignments
            for case in selected_cases(selected):
                try:
                    result = app.roundtrip(*case[:3])
                    result["pass"] = matches(case, result)
                    if case[0] == "startup-marker":
                        result["pass"] &= (
                            len(result["rounds"]) == 1
                            and result["rounds"][0]["model"].split("/", 1)[0]
                            == FAMILIES[family]
                        )
                    if assignments and case[0] == "exact-model":
                        result["pass"] &= (
                            result["activeModel"] == assignments["balanced"]
                        )
                    if assignments and result["rounds"]:
                        result["pass"] &= all(
                            row["model"] == assignments["balanced"]
                            for row in result["rounds"]
                        )
                    if assignments and result["classifiers"]:
                        result["pass"] &= (
                            result["classifiers"][0]["model"] == assignments["utility"]
                        )
                except RuntimeError as error:
                    result = {"case": case[0], "pass": False, "error": str(error)}
                    if "completion" in str(error):
                        report["cases"].append(result)
                        break
                report["cases"].append(result)
                print(
                    json.dumps(
                        {"family": family, "case": case[0], "pass": result["pass"]}
                    ),
                    flush=True,
                )
            expected_count = len(selected) if selected else len(CASES) + 1
            if not selected and len(report["cases"]) == len(CASES):
                report["cases"].append(
                    verify_plan(app, assignments.get("plan", assignments["frontier"]))
                )
            if args.switch_to and len(report["cases"]) == expected_count:
                report["cases"].append(switch_family(app, args.switch_to))
                expected_count += 1
            report["pass"] = len(report["cases"]) == expected_count and all(
                case["pass"] for case in report["cases"]
            )
        except RuntimeError as error:
            report.update({"pass": False, "error": str(error)})
            if debug := os.environ.get("XCSH_HERDR_AUDIT_DEBUG"):
                path = Path(debug)
                path.write_text(app.screen(), encoding="utf-8")
                path.chmod(0o600)
        finally:
            herdr("pane", "close", pane_id)
    return report


def main() -> int:
    """Run the selected live families from a Herdr-managed pane."""
    if os.environ.get("HERDR_ENV") != "1":
        message = "Run the family audit inside a Herdr-managed pane."
        raise SystemExit(message)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--family", action="append", choices=FAMILIES, required=True)
    parser.add_argument(
        "--case",
        action="append",
        choices=["startup-marker", *[case[0] for case in CASES]],
        default=[],
    )
    parser.add_argument("--switch-to", choices=FAMILIES)
    parser.add_argument("--require-context-estimate", action="store_true")
    parser.add_argument("--agent-dir", type=Path, default=Path.home() / ".xcsh/agent")
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("launcher", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    launcher = args.launcher[1:] if args.launcher[:1] == ["--"] else args.launcher
    if args.switch_to and (
        len(args.family) != 1 or args.switch_to in args.family or not args.case
    ):
        parser.error(
            "--switch-to needs one distinct starting family and at least one --case"
        )
    if not launcher:
        parser.error("supply the xcsh launcher after --")
    herdr("status", "server", "--json")
    herdr("pane", "current", "--current")
    reports = []
    for family in args.family:
        reports.append(run_family(family, args, launcher))
        args.report.write_text(json.dumps(reports, indent=2) + "\n")
        args.report.chmod(0o600)
        print(json.dumps({"family": family, "pass": reports[-1]["pass"]}), flush=True)
    return int(not all(report["pass"] for report in reports))


if __name__ == "__main__":
    raise SystemExit(main())
