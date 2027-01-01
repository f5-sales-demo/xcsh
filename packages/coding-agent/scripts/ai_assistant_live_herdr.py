# CLI execution, bounded lab HTTPS requests, and sanitized diagnostics are intentional.
# ruff: noqa: EM101, EM102, PLR2004, S310, S603, T201, TRY003, TRY301
"""Run read-only live Assistant conversations with an installed macOS executable."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import shlex
import subprocess
import tempfile
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.error import URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from ai_assistant_herdr import (
    ANSWER_TYPE,
    herdr,
    pane_shows,
    verify_primary_api,
    visible_text,
    wait_for,
)

MATRIX = (
    Path(__file__).resolve().parents[1] / "test/fixtures/ai-assistant-live-prompts.json"
)
ASSISTANT = "/api/gen-ai/namespaces/{namespace}/query"
EVENTS = "/api/data/namespaces/{namespace}/app_security/events"
CONFIG = "/api/config/namespaces/{namespace}/"
RESOURCE = re.compile(r"[a-z0-9][a-z0-9_.-]{0,62}")
REQUEST_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.IGNORECASE)
UNSAFE = re.compile(
    r"<\s*script|javascript:|Bearer\s+\S+|APIToken\s+\S+|\x1b", re.IGNORECASE
)
NO_ADMISSION = "AI Assistant requires an admitted human question"


class UnavailableError(Exception):
    """A required live resource is absent or expired."""


class NoRedirect(HTTPRedirectHandler):
    """Keep authenticated reads on the verified tenant origin."""

    def redirect_request(self, *_args: object, **_kwargs: object) -> None:
        """Reject redirect responses."""


def run_cli(
    executable: Path,
    *args: str,
    cwd: Path | None = None,
    input_text: str | None = None,
) -> str:
    """Read CLI output privately and report failures without subprocess payloads."""
    result = subprocess.run(
        [str(executable), *args],
        cwd=cwd,
        input=input_text,
        capture_output=True,
        text=True,
        timeout=35,
        check=False,
    )
    if result.returncode:
        raise AssertionError(f"CLI preflight failed at {args[0]}")
    return result.stdout.strip()


def digest(text: str) -> str:
    """Hash an exact input without retaining it in a verdict."""
    return hashlib.sha256(text.encode()).hexdigest()


class Lab:
    """Read current prerequisites and independently verify the selected event."""

    def __init__(
        self,
        executable: Path,
        context: str,
        tenant: str,
        namespace: str,
        *,
        seed_scoped_profile: bool = False,
    ) -> None:
        """Verify the installed CLI profile and hold its credential only in memory."""
        self.namespace = namespace
        self.tenant = tenant
        status = json.loads(
            run_cli(executable, "context", "validate", context, "--json")
        )
        if status.get("status") != "connected" or status.get("httpStatus") != 200:
            raise AssertionError("XC login profile validation did not return HTTP 200")
        contexts = json.loads(
            run_cli(executable, "context", "export", context, "--include-token")
        )["contexts"]
        (profile,) = contexts
        url = urlsplit(profile["apiUrl"])
        valid_origin = (
            url.scheme == "https" and (url.hostname or "").split(".", 1)[0] == tenant
        )
        if (
            not valid_origin
            or any((url.username, url.password, url.query, url.fragment))
            or url.path not in ("", "/")
        ):
            raise AssertionError(
                "the exported profile did not match the selected lab origin"
            )
        if not RESOURCE.fullmatch(namespace):
            raise AssertionError("invalid lab namespace")
        if namespace != profile["defaultNamespace"] and (
            not seed_scoped_profile or namespace not in status.get("namespaces", [])
        ):
            raise AssertionError(
                "the selected namespace is outside the verified lab profile"
            )
        self._origin = profile["apiUrl"].rstrip("/")
        self._token = profile["apiToken"]
        self._config = f"/api/config/namespaces/{namespace}/"
        self._events = f"/api/data/namespaces/{namespace}/app_security/events"
        self.configurations: dict[str, dict] = {}

    def _fetch(self, path: str, body: dict | None = None) -> dict:
        req = Request(
            self._origin + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={
                "Authorization": f"APIToken {self._token}",
                "Accept": "application/json",
                "Content-Type": "application/json",
            },
        )
        try:
            with build_opener(NoRedirect()).open(req, timeout=25) as response:
                raw = response.read(12 * 1024 * 1024 + 1)
                if len(raw) > 12 * 1024 * 1024:
                    raise UnavailableError(
                        "independent read exceeded its response bound"
                    )
                return json.loads(raw)
        except (URLError, TimeoutError, ValueError):
            raise UnavailableError("independent XC read failed") from None

    def inventory(self, resource: str) -> list[str]:
        """Return resource names verified in the active namespace."""
        items = self._fetch(self._config + resource)["items"]
        return sorted(
            {
                entry["name"]
                for entry in items
                if entry.get("namespace") == self.namespace
                and RESOURCE.fullmatch(entry.get("name", ""))
            }
        )

    def seed_local_profile(self, executable: Path, root: Path) -> str:
        """Create the same scoped lab profile privately for an immutable-ID candidate."""
        result = json.loads(
            run_cli(
                executable,
                "context",
                "create",
                self._origin,
                "--source=local",
                f"--namespace={self.namespace}",
                "--token-stdin",
                "--json",
                cwd=root,
                input_text=self._token + "\n",
            )
        )
        selector = result.get("selector")
        if not result.get("saved") or not isinstance(selector, str):
            raise AssertionError(
                "candidate could not save its isolated local lab profile"
            )
        status = json.loads(
            run_cli(
                executable,
                "context",
                "validate",
                selector,
                "--source=local",
                "--json",
                cwd=root,
            )
        )
        show = json.loads(
            run_cli(
                executable,
                "context",
                "show",
                selector,
                "--source=local",
                "--json",
                cwd=root,
            )
        )["context"]
        if (
            status.get("status") != "connected"
            or status.get("httpStatus") != 200
            or show.get("apiUrl", "").rstrip("/") != self._origin
            or show.get("defaultNamespace") != self.namespace
        ):
            raise AssertionError(
                "candidate's isolated profile did not verify the requested XC scope"
            )
        return selector

    def details(self, resource: str, name: str) -> dict:
        """Retrieve and scope-check configuration."""
        config = self._fetch(self._config + resource + "/" + quote(name, safe=""))
        if (
            config["metadata"].get("namespace") != self.namespace
            or config["metadata"].get("name") != name
        ):
            raise UnavailableError("independent resource scope did not match")
        return config

    def verified_site(self) -> str | None:
        """Choose a site whose configuration can be read in the requested scope."""
        for name in self.inventory("sites")[:8]:
            try:
                self.details("sites", name)
            except UnavailableError:
                continue
            return name
        return None

    def events(self, start: str, end: str, *, query: str | None = None) -> list[dict]:
        """Fetch bounded security records for an explicitly declared window."""
        data = {
            "namespace": self.namespace,
            "start_time": start,
            "end_time": end,
            "limit": 500,
            "sort": "DESCENDING",
        }
        if query:
            data["query"] = query
        return [
            json.loads(row) if isinstance(row, str) else row
            for row in self._fetch(self._events, data)["events"]
        ]

    def qualifying(self, rows: list[dict], load_balancers: set[str]) -> list[dict]:
        """Check scope, hostname, action, request identity and WAF attribution."""
        expected = {f"ves-io-http-loadbalancer-{name}" for name in load_balancers}
        events = [
            row
            for row in rows
            if row.get("namespace") == self.namespace
            and row.get("vh_name") in expected
            and row.get("action") == "block"
            and row.get("sec_event_type") == "waf_sec_event"
            and row.get("app_firewall_name")
            and REQUEST_ID.fullmatch(row.get("req_id", ""))
        ]
        return sorted(
            events,
            key=lambda row: (
                -datetime.fromisoformat(row["time"]).timestamp(),
                row["req_id"],
            ),
        )

    def prerequisites(self) -> tuple[dict, dict]:
        """Discover live inputs and compare implicit window strategies."""
        load_balancers = self.inventory("http_loadbalancers")
        with ThreadPoolExecutor(max_workers=4) as pool:
            configs = pool.map(
                lambda name: self.details("http_loadbalancers", name),
                load_balancers[:32],
            )
            self.configurations = dict(zip(load_balancers[:32], configs, strict=True))
        eligible = {
            label
            for label, config in self.configurations.items()
            if not config["metadata"].get("disable")
            and ("https" in config["spec"] or "https_auto_cert" in config["spec"])
            and config["spec"].get("app_firewall", {}).get("name")
        }
        end = datetime.now(UTC)
        start = end - timedelta(days=1)

        def by_host(name: str) -> tuple[str, list[dict], list[dict]]:
            host = json.dumps("ves-io-http-loadbalancer-" + name)
            query = f'{{vh_name={host},action="block"}}'
            outcomes = [
                self.qualifying(
                    self.events(
                        (end - timedelta(days=days)).isoformat(),
                        end.isoformat(),
                        query=query,
                    ),
                    {name},
                )
                for days in (1, 7)
            ]
            return name, outcomes[0], outcomes[1]

        with ThreadPoolExecutor(max_workers=3) as pool:
            per_host = list(pool.map(by_host, sorted(eligible)))
        recent = [row for _, rows, _ in per_host for row in rows]
        recent.sort(
            key=lambda row: (
                -datetime.fromisoformat(row["time"]).timestamp(),
                row["req_id"],
            )
        )
        recovery = sum(not daily and bool(weekly) for _, daily, weekly in per_host)
        comparison = {
            "eligible_load_balancers": len(eligible),
            "last_24h_with_matches": sum(bool(daily) for _, daily, _ in per_host),
            "seven_day_recoveries": recovery,
            "question_first_can_change_available_match": recovery > 0,
        }
        lb = (
            recent[0]["vh_name"].removeprefix("ves-io-http-loadbalancer-")
            if recent
            else next(iter(sorted(eligible)), None)
        )
        waf = self.inventory("app_firewalls")
        return {
            "namespace": self.namespace,
            "lb": lb,
            "otherLb": next((name for name in self.configurations if name != lb), None),
            "waf": waf[0] if waf else None,
            "site": self.verified_site(),
            "event": recent[0]["req_id"] if recent else None,
            "start": start.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "end": end.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "httpsWafBlock": bool(recent),
        }, comparison


def journal(directory: Path) -> list[dict]:
    """Read the task-owned session journal without retaining response bodies."""
    entries = []
    for path in directory.rglob("*.jsonl"):
        for line in path.read_text(encoding="utf-8").splitlines():
            try:
                entries.append(json.loads(line))
            except json.JSONDecodeError:
                continue  # A streaming write can leave a partial final line.
    return entries


def turn(entries: list[dict], prompt: str) -> list[dict]:
    """Identify settled logical outcomes after the exact submitted user turn."""
    for index in range(len(entries) - 1, -1, -1):
        msg = entries[index].get("message", {})
        parts = msg.get("content")
        if msg.get("role") != "user":
            continue
        if isinstance(parts, list):
            parts = "".join(
                part.get("text", "") for part in parts if part.get("type") == "text"
            )
        if parts != prompt:
            return []
        return [
            entry
            for entry in entries[index + 1 :]
            if entry.get("customType") == ANSWER_TYPE
            or (
                entry.get("message", {}).get("role") == "assistant"
                and entry["message"].get("stopReason") not in ("toolUse", None)
            )
        ]
    return []


def capture(pane: str) -> str:
    """Inspect bounded terminal text privately."""
    return visible_text(
        herdr("pane", "read", pane, "--source", "recent-unwrapped", "--lines", "90")
    )


def choose(pane: str, policy: dict, inputs: dict) -> None:
    """Validate actual choices before submitting the matrix's predefined selection."""
    options = [label.format_map(inputs) for label in policy["options"]]
    wait_for(
        lambda: "Which resource should I inspect?" in capture(pane),
        25,
        "missing grounded question",
    )
    text = capture(pane)
    if not all(option in text for option in options) or "HTTPS" not in text:
        raise AssertionError(
            "question did not display the verified resource options and distinguishing data"
        )
    if key := policy.get("key"):
        herdr("pane", "send-keys", pane, key)
        return
    label = policy["choice"].format_map(inputs)
    numbered = re.search(
        r"\b([1-9])\.\s+" + re.escape(label) + r"(?![a-z0-9_.-])", text
    )
    if not numbered:
        raise AssertionError("selected option had no numbered choice")
    herdr("pane", "send-keys", pane, numbered[1])
    if "Submit answers" in capture(pane):
        herdr("pane", "send-keys", pane, "enter")


def verify_event(
    lab: Lab,
    answer: str,
    trace: dict,
    posts: list[dict],
    prior: str | None,
) -> str:
    """Prove that the visible ID and actual Assistant wire query bind to XC."""
    match = re.search(r"Request ID (" + REQUEST_ID.pattern + ")", answer, re.IGNORECASE)
    if not match or trace.get("requestIdHash") != digest(match[1]):
        raise AssertionError("missing verified request-ID binding")
    request_id = match[1]
    if prior and request_id != prior:
        raise AssertionError("follow-up changed the verified request ID")
    event_calls = [
        request for request in trace["requests"] if request["path"] == EVENTS
    ]
    if not event_calls or any(call.get("status") != 200 for call in event_calls):
        raise AssertionError("expected successful XC event reads")
    if trace["operation"] == "event" and len(event_calls) != 1:
        raise AssertionError("a verified event follow-up repeated its read")
    window = event_calls[0]["window"]
    if sum(call["window"]["limit"] for call in event_calls) > 500 or any(
        call["window"]["start"] != window["start"]
        or call["window"]["end"] != window["end"]
        for call in event_calls
    ):
        raise AssertionError(
            "XC event reads exceeded the admitted window or scan limit"
        )
    span = datetime.fromisoformat(window["end"]) - datetime.fromisoformat(
        window["start"]
    )
    if trace["operation"] == "blocked-example" and span != timedelta(days=1):
        raise AssertionError("the expected 24-hour search window changed")
    records = lab.events(
        window["start"], window["end"], query=f"{{req_id={json.dumps(request_id)}}}"
    )
    matching = [
        row
        for row in records
        if row.get("req_id") == request_id
        and row.get("action") == "block"
        and row.get("namespace") == lab.namespace
    ]
    if not matching or (
        (" · WAF event · Policy " in answer)
        != any(
            row.get("sec_event_type") == "waf_sec_event"
            and row.get("app_firewall_name")
            for row in matching
        )
    ):
        raise AssertionError("event facts disagree with the independent XC read")
    if posts[0].get("queryHash") != digest(f"Explain security event {request_id}."):
        raise AssertionError("Assistant POST did not carry the verified request ID")
    insight = re.search(
        r"Examined \d+ records\.\n\n(.+?)\n\nSource: F5 XC AI Assistant",
        answer,
        re.DOTALL,
    )
    if not insight or not re.search(
        r"\b(?:block\w*|WAF|policy|violation|signature|security event)\b",
        insight[1],
        re.IGNORECASE,
    ):
        raise AssertionError(
            "the Assistant explanation lacked a relevant security finding"
        )
    cve = re.compile(r"\bCVE-\d{4}-\d{4,}\b", re.IGNORECASE)
    verified_cves = {
        value.upper()
        for row in matching
        for value in cve.findall(json.dumps(row.get("cves", [])))
    }
    if {value.upper() for value in cve.findall(insight[1])} - verified_cves:
        raise AssertionError(
            "the Assistant attributed the verified event to an unverified CVE"
        )
    if trace["operation"] == "blocked-example":
        name = matching[0]["vh_name"].removeprefix("ves-io-http-loadbalancer-")
        config = lab.configurations.get(name) or lab.details("http_loadbalancers", name)
        spec = config["spec"]
        if (
            not any(
                isinstance(spec.get(key), dict) for key in ("https", "https_auto_cert")
            )
            or f"Load balancer {name}" not in answer
            or f"Applied WAF policy {spec.get('app_firewall', {}).get('name')}"
            not in answer
        ):
            raise AssertionError(
                "HTTPS or WAF configuration did not match the event's load balancer"
            )
    return request_id


def verify_inventory(lab: Lab, oracle: str, answer: str) -> None:
    """Compare inventory counts and named configuration facts with XC."""
    if oracle in ("lbInventory", "wafInventory", "siteInventory"):
        resource, label = {
            "lbInventory": ("http_loadbalancers", "HTTP load balancers"),
            "wafInventory": ("app_firewalls", "WAF policies"),
            "siteInventory": ("sites", "MCN sites"),
        }[oracle]
        if f"{label} ({len(lab.inventory(resource))})" not in answer:
            raise AssertionError(
                "displayed inventory count disagrees with the independent XC read"
            )
    if oracle in ("lb", "otherLb"):
        name = next(
            (
                label
                for label in lab.configurations
                if answer.startswith(
                    f"Source: F5 XC API · Namespace {lab.namespace}\n\n{label} ·"
                )
            ),
            None,
        )
        if name is None:
            raise AssertionError("named load-balancer configuration was absent")
        spec = lab.configurations[name]["spec"]
        for protocol, expected in (
            ("https_auto_cert", "HTTPS (automatic certificate)"),
            ("https", "HTTPS"),
            ("http", "HTTP"),
        ):
            if isinstance(spec.get(protocol), dict):
                if f"{name} · {expected}" not in answer:
                    raise AssertionError(
                        "listener differed from the independent XC configuration"
                    )
                break


def verify_wire(step: dict, trace: dict, model: str, namespace: str) -> list[dict]:
    """Verify scope, read-only endpoints, and the Assistant query budget."""
    if step.get("operation") and trace.get("operation") != step["operation"]:
        raise AssertionError("structured intent resolved to a different operation")
    if step.get("operation") and trace.get("planner") != model:
        raise AssertionError("structured intent used an unexpected model")
    if step.get("control") and trace.get("choices") != len(step["control"]["options"]):
        raise AssertionError("grounded choices did not settle in the original turn")
    if any(r["namespaceHash"] != digest(namespace) for r in trace["requests"]):
        raise AssertionError("wire request escaped the active namespace")
    allowed = {
        ASSISTANT,
        EVENTS,
        *(
            CONFIG + r + suffix
            for r in ("http_loadbalancers", "app_firewalls", "sites")
            for suffix in ("", "/{name}")
        ),
    }
    if any(
        r["path"] not in allowed
        or (r["method"] != ("GET" if r["path"].startswith(CONFIG) else "POST"))
        for r in trace["requests"]
    ):
        raise AssertionError("unexpected XC endpoint or method")
    posts = [request for request in trace["requests"] if request["path"] == ASSISTANT]
    if len(posts) != step["assistantPosts"] or any(
        post["queryBytes"] > 2048 for post in posts
    ):
        raise AssertionError("wrong Assistant POST count or UTF-8 byte budget")
    if (
        step.get("responseForms")
        and posts[0].get("responseForm") not in step["responseForms"]
    ):
        raise AssertionError("unexpected platform response form")
    return posts


def verify_operation_evidence(
    step: dict,
    lab: Lab,
    answer: str,
    trace: dict,
    posts: list[dict],
    prompt: str,
    prior: str | None,
) -> str | None:
    """Compare the selected resource and request with independent XC evidence."""
    if step.get("oracle") in ("httpsWafBlock", "priorEvent"):
        return verify_event(
            lab,
            answer,
            trace,
            posts,
            prior if step["oracle"] == "priorEvent" else None,
        )
    if step.get("oracle") == "directFilter" and posts[0].get("queryHash") != digest(
        prompt.removeprefix("Ask the F5 XC AI Assistant: ")
    ):
        raise AssertionError(
            "the direct filter wire query changed the submitted constraints"
        )
    if step.get("oracle") == "site":
        match = re.match(
            r"Source: F5 XC API · Namespace [^\n]+\n\n([a-z0-9_.-]+) · Site ", answer
        )
        if not match or posts[0].get("queryHash") != digest(
            f"Analyze MCN site {match[1]} posture."
        ):
            raise AssertionError(
                "site posture query did not carry the verified site reference"
            )
        lab.details("sites", match[1])
    verify_inventory(lab, step.get("oracle", ""), answer)
    return None


def verify(
    step: dict,
    outcome: dict,
    prompt: str,
    lab: Lab,
    model: str,
    phase: str,
    prior: str | None,
) -> str | None:
    """Compare this turn's recorded evidence to its declared expectation."""
    is_assistant = outcome.get("customType") == ANSWER_TYPE
    msg = outcome.get("message", {})
    answer = (
        outcome["content"]
        if is_assistant
        else "\n".join(
            part.get("text", "")
            for part in msg.get("content", [])
            if part.get("type") == "text"
        )
    )
    if UNSAFE.search(answer) or NO_ADMISSION in answer:
        raise AssertionError("unsafe or unadmitted Assistant content")
    if is_assistant != (step["route"] != "ordinary"):
        raise AssertionError("wrong logical route")
    for index, marker in enumerate(step["required"], 1):
        if marker not in answer:
            raise AssertionError(f"transcript missing required marker {index}")
    if not is_assistant:
        if f"{msg.get('provider')}/{msg.get('model')}" != model:
            raise AssertionError(
                "ordinary response used an unexpected provider or model"
            )
        return prior
    if (
        "assistantError" in step
        and outcome.get("details", {}).get("failed") != step["assistantError"]
    ):
        raise AssertionError(
            "the Assistant's semantic success or failure differed from the declared outcome"
        )
    if (
        step.get("allowInsightUnavailable")
        and outcome.get("details", {}).get("failed")
        and "could not provide a supported answer" not in answer
    ):
        raise AssertionError(
            "unavailable Assistant insight lacked an explicit recovery"
        )
    trace = outcome.get("details", {}).get("trace")
    if phase == "baseline":
        return None
    if (
        not trace
        or trace.get("inputHash") != digest(prompt)
        or trace.get("route") != step["route"]
    ):
        raise AssertionError(
            "turn trace did not bind the admitted route and exact prompt"
        )
    posts = verify_wire(step, trace, model, lab.namespace)
    return verify_operation_evidence(step, lab, answer, trace, posts, prompt, prior)


def receipt(outcomes: list[dict]) -> dict:
    """Retain request shapes and counts without keeping the session payloads."""
    outcome = outcomes[0] if len(outcomes) == 1 else {}
    details = outcome.get("details", {})
    trace = details.get("trace", {})
    requests = Counter(
        (
            r["method"],
            r["path"],
            r.get("status"),
            r.get("responseForm"),
            r.get("queryBytes"),
        )
        for r in trace.get("requests", [])
    )
    return {
        "logicalOutcomes": len(outcomes),
        "admitted": trace.get("route"),
        "operation": trace.get("operation"),
        "choices": trace.get("choices"),
        "assistantError": details.get("failed"),
        "requests": [
            {
                "method": method,
                "path": path,
                "status": status,
                "form": form,
                "queryBytes": size,
                "count": count,
            }
            for (method, path, status, form, size), count in requests.items()
        ],
    }


def execute_case(
    case: dict, root: Path, args: argparse.Namespace, lab: Lab, inputs: dict
) -> list[dict]:
    """Run one conversation from a clean journal in a task-owned Herdr pane."""
    if any(
        (step.get("oracle") == "httpsWafBlock" and not inputs["httpsWafBlock"])
        or any(inputs[key] is None for key in re.findall(r"\{(\w+)\}", step["prompt"]))
        for step in case["steps"]
    ):
        return [
            {
                "case": case["name"],
                "verdict": "UNAVAILABLE",
                "reason": "live prerequisite missing",
            }
        ]
    directory = root / case["name"]
    directory.mkdir()
    sessions = directory / "sessions"
    pane = json.loads(
        herdr(
            "pane",
            "split",
            "--current",
            "--direction",
            "down",
            "--cwd",
            str(root if args.legacy_profile_executable else directory),
            "--no-focus",
            "--env",
            f"ZDOTDIR={root}",
            "--env",
            f"TMPDIR={directory}",
        )
    )["result"]["pane"]["pane_id"]
    results = []
    try:
        wait_for(
            lambda: pane_shows(pane, "XCSH_LIVE_ASSISTANT_SHELL_READY"),
            20,
            "shell did not become ready",
        )
        command = [
            str(args.executable),
            f"--context={args.session_context}",
            f"--model={args.model}",
            f"--session-dir={sessions}",
            "--no-extensions",
            "--no-skills",
            "--no-rules",
            "--no-memories",
            "--no-title",
        ]
        if args.legacy_profile_executable:
            command.append("--context-source=local")
        herdr("pane", "run", pane, shlex.join(command))
        wait_for(
            lambda: all(
                word in capture(pane)
                for word in (
                    "idle",
                    args.model.split("/", 1)[1],
                    lab.tenant,
                    lab.namespace,
                )
            ),
            25,
            "model or context not visible in startup banner",
        )
        prior: str | None = None
        for number, declared in enumerate(case["steps"], 1):
            prompt = declared["prompt"].format_map(inputs)
            step = {
                **declared,
                "required": [
                    marker.format_map(inputs) for marker in declared["required"]
                ],
            }
            expected = {"case": case["name"], "step": number, "expected": step["route"]}
            offset = len(journal(sessions))
            herdr("pane", "run", pane, prompt)
            try:
                if step.get("control") and args.phase != "baseline":
                    choose(pane, step["control"], inputs)
                if step["route"] == "slash":
                    wait_for(
                        lambda required=step["required"]: all(
                            marker in capture(pane) for marker in required
                        ),
                        12,
                        "slash outcome missing",
                    )
                    if len(journal(sessions)) > offset and turn(
                        journal(sessions)[offset:], prompt
                    ):
                        raise AssertionError(
                            "slash command appended an Assistant answer"
                        )
                    prior = None
                    results.append({**expected, "verdict": "PASS"})
                    continue
                if args.phase == "baseline" and step["route"] == "live":
                    # Older source can open a model-driven question; do not answer it or replay the turn.
                    wait_for(
                        lambda offset=offset, prompt=prompt: (
                            bool(turn(journal(sessions)[offset:], prompt))
                            or "Which resource" in capture(pane)
                        ),
                        45,
                        "no settled baseline outcome",
                    )
                else:
                    wait_for(
                        lambda offset=offset, prompt=prompt: bool(
                            turn(journal(sessions)[offset:], prompt)
                        ),
                        step.get("timeout", 180 if step.get("apiTool") else 60),
                        "no settled logical outcome",
                    )
                # Direct turns flush before exposing the final phase. The journal is
                # authoritative even when the footer has scrolled out of the pane.
                time.sleep(0.35)
                entries = journal(sessions)[offset:]
                actual = turn(entries, prompt)
                if len(actual) != 1:
                    raise AssertionError("expected exactly one logical outcome")
                prior = verify(
                    step, actual[0], prompt, lab, args.model, args.phase, prior
                )
                if step.get("apiTool"):
                    verify_primary_api(step, entries)
                results.append({**expected, "verdict": "PASS", **receipt(actual)})
            except (AssertionError, UnavailableError) as error:
                results.append(
                    {
                        **expected,
                        "verdict": "FAIL",
                        "reason": str(error),
                        **receipt(turn(journal(sessions)[offset:], prompt)),
                    }
                )
                break
    except AssertionError as error:
        results.append({"case": case["name"], "verdict": "FAIL", "reason": str(error)})
    finally:
        herdr("pane", "close", pane)
    return results


def main() -> int:
    """Run the requested phase and emit sanitized JSON Lines verdicts."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", required=True, type=Path)
    parser.add_argument("--sha256", required=True)
    parser.add_argument(
        "--legacy-profile-executable",
        type=Path,
        help=(
            "Use a verified legacy installation to seed a temporary local lab profile "
            "for the candidate."
        ),
    )
    parser.add_argument("--context", required=True)
    parser.add_argument("--tenant", required=True)
    parser.add_argument("--namespace", required=True)
    parser.add_argument("--model", default="litellm/gpt-6.2-sol")
    parser.add_argument(
        "--phase",
        choices=("baseline", "candidate", "held-out", "release"),
        required=True,
    )
    parser.add_argument("--case", action="append")
    parser.add_argument("--jobs", type=int, choices=(1, 2), default=1)
    args = parser.parse_args()
    if (
        platform.system() != "Darwin"
        or os.environ.get("HERDR_ENV") != "1"
        or not args.model.startswith("litellm/")
    ):
        parser.error(
            "Run in an authorized managed MacBook Herdr pane with a LiteLLM model."
        )
    args.executable = args.executable.resolve(strict=True)
    with args.executable.open("rb") as binary:
        checksum = hashlib.file_digest(binary, "sha256").hexdigest()
    if args.sha256 != checksum:
        parser.error(
            "Verify the selected executable digest before running the live matrix."
        )
    cases = json.loads(MATRIX.read_text(encoding="utf-8"))
    if len(cases) != 54 or sum(case["heldOut"] for case in cases) != 8:
        parser.error(
            "The matrix must include its 54 conversations and eight held-out paraphrases."
        )
    cases = [
        case
        for case in cases
        if (not args.case or case["name"] in args.case)
        and (args.phase == "release" or case["heldOut"] == (args.phase == "held-out"))
    ]
    if not cases:
        parser.error("No cases match the selected phase.")
    profile_executable = args.legacy_profile_executable or args.executable
    lab = Lab(
        profile_executable,
        args.context,
        args.tenant,
        args.namespace,
        seed_scoped_profile=args.legacy_profile_executable is not None,
    )
    comparison: dict[str, object]
    if all(case["family"] == "mcn" for case in cases):
        inputs, comparison = {"site": lab.verified_site()}, {}
    else:
        inputs, comparison = lab.prerequisites()
    print(
        json.dumps(
            {
                "version": run_cli(args.executable, "--version"),
                "sha256": checksum,
                "phase": args.phase,
                "model": args.model,
                "scope": "verified",
                "windowComparison": comparison,
            }
        ),
        flush=True,
    )
    counts = {"PASS": 0, "FAIL": 0, "UNAVAILABLE": 0}
    with tempfile.TemporaryDirectory(prefix="xcsh-live-assistant-herdr-") as directory:
        root = Path(directory)
        args.session_context = (
            lab.seed_local_profile(args.executable, root)
            if args.legacy_profile_executable
            else args.context
        )
        (root / ".zshrc").write_text(
            "print -r -- XCSH_LIVE_ASSISTANT_SHELL_READY\n", encoding="utf-8"
        )

        def publish(result: list[dict]) -> None:
            for verdict in result:
                counts[verdict["verdict"]] += 1
                print(json.dumps(verdict), flush=True)

        ordinary = [
            case
            for case in cases
            if not any(step.get("control") for step in case["steps"])
        ]
        controls = [case for case in cases if case not in ordinary]
        with ThreadPoolExecutor(max_workers=args.jobs) as pool:
            for result in pool.map(
                lambda case: execute_case(case, root, args, lab, inputs), ordinary
            ):
                publish(result)
        # Grounded options must remain visible. Concurrent splits can hide the
        # lower choices even when the interaction itself opened correctly.
        for case in controls:
            publish(execute_case(case, root, args, lab, inputs))
    print(json.dumps({"totals": counts}), flush=True)
    return int(bool(counts["FAIL"] or counts["UNAVAILABLE"]))


if __name__ == "__main__":
    raise SystemExit(main())
