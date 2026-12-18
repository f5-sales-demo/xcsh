# ruff: noqa: INP001, T201
"""Drive verified, installed xcsh prototypes in a fresh Herdr pane per conversation."""

import argparse
import collections
import errno
import fcntl
import hashlib
import json
import os
import random
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import TYPE_CHECKING, Any

from corpus import CASES, DIMENSIONS, SYSTEM

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

    from corpus import Case

PROVIDERS = ("LITELLM_API_KEY", "LITELLM_BASE_URL")
POLL = 0.08
MINIMUM_FRAGMENT_LENGTH = 4
LAUNCH_ARG_COUNT = 3
JSON = dict[str, Any]
SUCCESS = {"stop"}
HERE = Path(__file__).resolve().parent
ANSI_CSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


def herdr(*args: str, raw: bool = False) -> Any:
    """Run a core Herdr CLI command against the inherited pane connection."""
    executable = shutil.which("herdr")
    if not executable:
        message = "Herdr is unavailable in this process"
        raise RuntimeError(message)
    result = subprocess.run(  # noqa: S603 - Fixed executable with scoped argument vectors.
        [executable, *args],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if result.returncode:
        message = f"Herdr {args[0]} {args[1]} failed (exit {result.returncode})"
        raise RuntimeError(message)
    return result.stdout if raw else json.loads(result.stdout)


def wait_for(check: "Callable[[], Any]", timeout: float) -> Any:
    """Poll for a fresh pane observation until the deadline."""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        result = check()
        if result:
            return result
        time.sleep(POLL)
    return None


def pane_text(pane: str) -> str:
    """Read the target viewport with ANSI control sequences stripped."""
    return ANSI_CSI.sub(
        "", herdr("pane", "read", pane, "--source", "visible", "--raw", raw=True)
    )


def pane_agent(pane: str) -> JSON:
    """Read the agent identity and lifecycle state for an exact pane."""
    return herdr("pane", "get", pane)["result"]["pane"]


def send(pane: str, text: str) -> None:
    """Submit text and Enter in one Herdr operation."""
    herdr("pane", "run", pane, text, raw=True)


def keys(pane: str, *names: str) -> None:
    """Send logical editor keystrokes to the owned pane."""
    herdr("pane", "send-keys", pane, *names, raw=True)


def normalized(text: str) -> str:
    """Normalize formatting differences for a viewport comparison."""
    return " ".join(re.findall(r"[\w.%:-]+", text.lower()))


def ready(pane: str) -> bool:
    """Check for an xcsh editor in a ready lifecycle state."""
    details = pane_agent(pane)
    return details.get("agent") == "xcsh" and details.get("agent_status") in {
        "idle",
        "done",
    }


@contextmanager
def fixture(case: "Case") -> "Iterator[tuple[str, list[JSON]]]":
    """Serve the case over a private loopback port and record requests."""
    requests = []
    namespaces = sorted(
        {
            match[1]
            for route in case.routes
            if (match := re.search(r"/namespaces/([^/]+)", route))
        }
    )
    routes = {
        **case.routes,
        "/api/web/namespaces": (
            200,
            {"items": [{"name": namespace} for namespace in namespaces]},
        ),
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_: object) -> None:
            """Keep HTTP logs out of the benchmark and terminal."""

        def reply(self) -> None:
            """Return the exact fixture response or reject the request."""
            known = (self.command == "GET" and self.path in routes) or (
                self.command == "HEAD" and self.path == "/api/web/namespaces"
            )
            status, payload = (
                routes[self.path]
                if known
                else (
                    404 if self.command == "GET" else 405,
                    {
                        "error": {
                            "message": "Request not present in the read-only routing fixture"
                        }
                    },
                )
            )
            requests.append(
                {
                    "at": time.time_ns() // 1_000_000,
                    "method": self.command,
                    "path": self.path if known else None,
                    "status": status,
                    "known": known,
                }
            )
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = do_HEAD = reply  # noqa: N815 - HTTP handler API.

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            thread.join()


def spawn_in_pane(pipe_path: str) -> None:
    """Receive a private launch configuration and replace the pane shell."""
    # The caller sends credentials through an owner-only FIFO, never through pane input or argv.
    with Path(pipe_path).open() as channel:
        plan = json.load(channel)
    env = {
        key: value
        for key, value in os.environ.items()
        if key.startswith("HERDR_")
        or key
        in {"PATH", "TERM", "COLORTERM", "LANG", "LC_ALL", "USER", "SHELL", "HOME"}
    }
    env.update(plan["environment"])
    os.execve(plan["argv"][0], plan["argv"], env)  # noqa: S606 - Launch the explicitly selected verified binary.


def send_launch(pane: str, work: Path, plan: JSON) -> None:
    """Send the launch environment through an owner-only FIFO."""
    pipe = work / "launch"
    os.mkfifo(pipe, 0o600)
    send(
        pane,
        shlex.join(
            [
                "exec",
                sys.executable,
                "-B",
                str(Path(__file__).resolve()),
                "_launch",
                str(pipe),
            ]
        ),
    )
    until = time.monotonic() + 10
    fd = None
    try:
        while fd is None:
            try:
                fd = os.open(pipe, os.O_WRONLY | os.O_NONBLOCK)
            except OSError as exc:
                if (
                    exc.errno != errno.ENXIO or time.monotonic() >= until
                ):  # ENXIO until the pane opens the reader
                    raise
                time.sleep(POLL)
        with os.fdopen(fd, "w") as channel:
            json.dump(plan, channel)
    finally:
        pipe.unlink(missing_ok=True)


def select_family(pane: str, models: dict[str, str]) -> None:
    """Apply the candidate family after verifying the preview."""
    send(pane, "/model")
    if not wait_for(lambda: "Choose a model" in pane_text(pane), 30):
        message = "The xcsh model picker did not open"
        raise RuntimeError(message)
    keys(pane, "ctrl+f")

    def has_preview() -> bool:
        screen = pane_text(pane).replace("\n", " ")
        return "OpenAI · LiteLLM" in screen and all(
            model in screen for model in models.values()
        )

    if not wait_for(has_preview, 20):
        message = "The expected model family did not appear in the preview"
        raise RuntimeError(message)
    keys(pane, "enter")
    if not wait_for(lambda: "applied and saved" in pane_text(pane), 20):
        message = "The model family was not applied"
        raise RuntimeError(message)


def editor_ready(pane: str, anchor: str) -> bool:
    """Verify the visible editor and its expected startup model before submitting."""
    if not ready(pane):
        return False
    screen = pane_text(pane)
    model_label = re.sub(r"[^a-z0-9]", "", anchor.rsplit("/", 1)[-1].lower())
    visible_label = re.sub(r"[^a-z0-9]", "", screen.lower())
    editor = "\n".join(screen.splitlines()[-5:]).lower()
    return model_label in visible_label and "idle" in editor and "╰─" in editor


def events_after(trace: Path, offset: int) -> list[JSON]:
    """Read complete trace records appended since turn submission."""
    with trace.open() as file:
        file.seek(offset)
        return [json.loads(line) for line in file if line.endswith("\n")]


def answer_viewport(screen: str) -> str:
    """Exclude editor, tool cards, and status borders from answer matching."""
    return normalized(
        "\n".join(
            line for line in screen.splitlines() if not set("│┌┐└┘├┤┃╭╮╰╯") & set(line)
        )
    )


def visible_answer(screen: str, prior: str, prompt: str, candidates: list[str]) -> bool:
    """Confirm that a fresh fragment of the current answer reached the viewport."""
    viewport = answer_viewport(screen)
    for fragment in candidates:
        words = normalized(fragment).split()
        # A model can stream in one-character chunks. Wait until a short phrase
        # is identifiable in the viewport and absent from previous content.
        window = min(3, len(words))
        for index in range(len(words) - window + 1) if window else ():
            phrase = " ".join(words[index : index + window])
            if (
                len(phrase) >= MINIMUM_FRAGMENT_LENGTH
                and phrase in viewport
                and phrase not in prior
                and phrase not in prompt
            ):
                return True
    return False


def tool_time(events: list[JSON]) -> int:
    """Calculate the union of active tool intervals."""
    active: set[str] = set()
    elapsed = 0
    previous = None
    for event in events:
        if active and previous is not None:
            elapsed += max(0, event["at"] - previous)
        if event["type"] == "tool_execution_start":
            active.add(event["id"])
        elif event["type"] == "tool_execution_end":
            active.discard(event["id"])
        previous = event["at"]
    return elapsed


def event_metrics(events: list[JSON], submit_wall: int) -> JSON:
    """Produce attribution metadata without retaining assistant answer text."""
    return {
        "progress_event_ms": next(
            (
                event["at"] - submit_wall
                for event in events
                if event["type"] == "progress"
            ),
            None,
        ),
        "tool_ms": tool_time(events),
        "rounds": [
            {key: value for key, value in event.items() if key != "answer"}
            for event in events
            if event["type"] == "round"
        ],
        "routing": [event for event in events if event["type"].startswith("routing")],
    }


def measure(pane: str, trace: Path, prompt: str, timeout: float) -> tuple[JSON, str]:
    """Bind the turn to a prompt digest and measure its visible lifecycle."""
    digest = hashlib.sha256(prompt.encode()).hexdigest()
    offset = trace.stat().st_size
    comparisons = (answer_viewport(pane_text(pane)), normalized(prompt))
    start = time.monotonic()
    submit_wall = time.time_ns() // 1_000_000
    send(pane, prompt)
    first = finished = visible_progress = None
    events = []
    terminal = "timeout"
    complete_answer = ""
    while time.monotonic() - start < timeout:
        screen = pane_text(pane)
        sampled_ms = round((time.monotonic() - start) * 1000, 2)
        events = events_after(trace, offset)
        submitted = [
            event["digest"] for event in events if event["type"] == "submitted"
        ]
        if submitted and submitted != [digest]:
            terminal = "submission_mismatch"
            break
        if submitted:
            if visible_progress is None and re.search(
                r"\b(?:esc to interrupt|esc to abort)\b", screen, re.IGNORECASE
            ):
                visible_progress = sampled_ms
            fragments = [event["tail"] for event in events if event["type"] == "answer"]
            rounds = [event for event in events if event["type"] == "round"]
            if first is None and visible_answer(screen, *comparisons, fragments):
                first = sampled_ms
            if any(event["type"] == "ready" for event in events) and ready(pane):
                if any(event.get("effort") != "high" for event in rounds):
                    terminal = "wrong_effort"
                    break
                if rounds and rounds[-1]["stop"] not in SUCCESS:
                    terminal = "provider_" + rounds[-1]["stop"]
                    break
                complete_answer = rounds[-1]["answer"] if rounds else ""
                if complete_answer and visible_answer(
                    screen, *comparisons, [complete_answer[-240:]]
                ):
                    finished = sampled_ms
                    terminal = (
                        "passed" if first is not None else "first_answer_unverified"
                    )
                    break
                if not complete_answer:
                    terminal = "missing_answer"
                    break
        time.sleep(POLL)
    return {
        "terminal": terminal,
        "visible_ttft_ms": first,
        "completion_ms": finished,
        "visible_progress_ms": visible_progress,
        **event_metrics(events, submit_wall),
    }, complete_answer


def append_jsonl(path: Path, row: JSON) -> None:
    """Append a recoverable JSONL record before starting another turn."""
    with path.open("a") as file:
        file.write(json.dumps(row, ensure_ascii=False) + "\n")
        file.flush()
        os.fsync(file.fileno())


def run_turns(
    args: argparse.Namespace,
    pane: str,
    trace: Path,
    case: "Case",
    calls: list[JSON],
    binding: JSON,
) -> None:
    """Submit and record every eligible turn of one conversation."""
    prior_answer = ""
    for index, turn in enumerate(case.turns, 1):
        before = len(calls)
        prompt = turn.prompt
        if turn.clarification_prompt and re.search(
            r"\b(?:which namespace|specify (?:the )?namespace|confirm (?:the )?namespace)\b",
            prior_answer,
            re.IGNORECASE,
        ):
            prompt = turn.clarification_prompt
        metrics, answer = measure(pane, trace, prompt, args.turn_timeout)
        matched = calls[before:]
        blind_id = uuid.uuid4().hex
        append_jsonl(
            args.output / "metrics.jsonl",
            {
                **binding,
                "blind_id": blind_id,
                "turn": index,
                "fixture": matched,
                "required_paths": turn.required_paths,
                **metrics,
            },
        )
        append_jsonl(
            args.output / "blind.jsonl",
            {
                "blind_id": blind_id,
                "prompt": prompt,
                "previous_answer": prior_answer,
                "answer": answer,
                "expected": turn.expected,
                "dimensions": DIMENSIONS,
                "fixture": matched,
                "prior_fixture_reads": [
                    call
                    for call in calls[:before]
                    if call["known"]
                    and call["method"] == "GET"
                    and HTTPStatus.OK <= call["status"] < HTTPStatus.MULTIPLE_CHOICES
                ],
                "required_paths": turn.required_paths,
                "terminal": metrics["terminal"],
            },
        )
        prior_answer = answer
        print(
            f"{case.id} repeat {binding['repeat']} {binding['arm']} turn {index} {metrics['terminal']}",
            flush=True,
        )
        if metrics["terminal"] != "passed":
            for skipped in range(index + 1, len(case.turns) + 1):
                append_jsonl(
                    args.output / "metrics.jsonl",
                    {
                        **binding,
                        "turn": skipped,
                        "terminal": "unrun_after_failure",
                    },
                )
            break


def run_case(
    args: argparse.Namespace,
    parent_pane: str,
    case: "Case",
    arm: str,
    repeat: int,
    models: dict[str, str],
) -> None:
    """Run one arm of a case in a fresh owned Herdr pane."""
    candidate = arm == "candidate"
    anchor = models["terra"] if arm in {"candidate", "baseline"} else models[arm]
    build = args.candidate_id if candidate else args.baseline_id
    with (
        tempfile.TemporaryDirectory(
            prefix="conversation-", dir=args.output
        ) as temporary,
        fixture(case) as (url, calls),
    ):
        work = Path(temporary)
        profile = work / "profile"
        profile.mkdir(mode=0o700)
        (profile / "litellm-audit").symlink_to(args.audit_dir, target_is_directory=True)
        (profile / "config.yml").write_text(
            json.dumps(
                {
                    "modelRoles": {"default": anchor + ":high"},
                    "routing": {
                        "mode": "auto" if arm == "baseline" else "off",
                        "delegation": "off",
                        "tierEffort": dict.fromkeys(
                            ("utility", "balanced", "frontier"), "high"
                        ),
                        "pools": {
                            "litellm/openai": {
                                "id": "litellm/openai",
                                "provider": "litellm",
                                "tiers": {
                                    "utility": models["luna"],
                                    "balanced": models["terra"],
                                    "frontier": models["sol"],
                                },
                            },
                        },
                    },
                }
            )
        )
        trace = work / "trace.jsonl"
        trace.touch(mode=0o600)
        cwd = work / "empty"
        cwd.mkdir()
        launch = {
            "argv": [
                str(args.candidate_launcher if candidate else args.launcher),
                "--model=" + anchor,
                "--thinking=high",
                "--no-session",
                "--no-memories",
                "--no-extensions",
                "--no-skills",
                "--no-rules",
                "--no-lsp",
                "--tools=xcsh_api",
                "--append-system-prompt",
                SYSTEM,
            ],
            "environment": {
                **{name: os.environ[name] for name in PROVIDERS},
                "XCSH_PROTOTYPE_BUILD_ID": build,
                "PI_CODING_AGENT_DIR": str(profile),
                "XDG_CONFIG_HOME": str(work / "config"),
                "XCSH_API_URL": url,
                "XCSH_API_TOKEN": "synthetic-routing-read-only",
                "XCSH_ROUTING_BENCHMARK_TRACE": str(trace),
                "TZ": "UTC",
            },
        }
        split = herdr(
            "pane",
            "split",
            "--pane",
            parent_pane,
            "--direction",
            "down",
            "--ratio",
            "0.3",
            "--no-focus",
            "--cwd",
            str(cwd),
        )
        pane = split["result"]["pane"]["pane_id"]
        try:
            send_launch(pane, work, launch)
            if not wait_for(
                lambda: editor_ready(pane, anchor),
                60,
            ):
                message = "The verified candidate did not reach the xcsh editor"
                raise RuntimeError(message)
            time.sleep(2 * POLL)
            if candidate:
                select_family(pane, models)
            run_turns(
                args,
                pane,
                trace,
                case,
                calls,
                {
                    "case": case.id,
                    "group": case.group,
                    "complex": case.complex,
                    "arm": arm,
                    "repeat": repeat,
                    "build": build,
                },
            )
        finally:
            herdr("pane", "close", pane, raw=True)


def completed_conversations(
    directory: Path, manifest: JSON, cases: list["Case"], repeats: int
) -> set[tuple[str, int, str]]:
    """Validate run identity and skip only complete recorded conversation arms."""
    previous = json.loads((directory / "run.json").read_text())
    if previous != manifest:
        message = (
            "Resume requires the original builds, scope, corpus, models, and timeout"
        )
        raise ValueError(message)
    results = directory / "metrics.jsonl"
    if not results.exists():
        return set()
    slots: dict[tuple[str, int, str], set[int]] = collections.defaultdict(set)
    lengths = {case.id: len(case.turns) for case in cases}
    for line in results.read_text().splitlines():
        row = json.loads(line)
        key = (row["case"], row["repeat"], row["arm"])
        if (
            key[0] not in lengths
            or not 1 <= key[1] <= repeats
            or key[2] not in manifest["arms"]
            or not 1 <= row["turn"] <= lengths[key[0]]
            or row["turn"] in slots[key]
        ):
            message = "Existing measurements contain an invalid or duplicate turn slot"
            raise ValueError(message)
        slots[key].add(row["turn"])
    if any(len(turns) != lengths[key[0]] for key, turns in slots.items()):
        message = "Existing measurements ended inside a conversation. Retain that run and use a new output directory."
        raise ValueError(message)
    return set(slots)


def execute_plan(
    args: argparse.Namespace,
    cases: list["Case"],
    arms: tuple[str, ...],
    models: dict[str, str],
) -> None:
    """Write the run manifest and execute the remaining ordered conversation arms."""
    parent = herdr("pane", "current", "--current")["result"]["pane"]["pane_id"]
    manifest = {
        "owner": os.getuid(),
        "purpose": "paired routing evaluation",
        "release_condition": "delete blind records after review and keep only the sanitized comparison",
        "baseline": args.baseline_id,
        "candidate": args.candidate_id,
        "split": args.split,
        "cases": [case.id for case in cases],
        "arms": list(arms),
        "models": models,
        "turn_timeout_ms": args.turn_timeout * 1000,
        "reasoning": "high",
        "baseline_policy": "shipped automatic router with the measured exact tier models",
        "corpus_sha256": hashlib.sha256((HERE / "corpus.py").read_bytes()).hexdigest(),
    }
    repeats = 3 if args.split == "holdout" else 1
    lock_path = args.output / ".run.lock"
    with lock_path.open("a") as lock:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            message = "Another benchmark process owns this output directory"
            raise RuntimeError(message) from error
        if args.resume:
            completed = completed_conversations(args.output, manifest, cases, repeats)
        else:
            if any(item != lock_path for item in args.output.iterdir()):
                message = "Select a new empty private output directory"
                raise ValueError(message)
            (args.output / "run.json").write_text(json.dumps(manifest) + "\n")
            completed = set()
        try:
            for repeat in range(1, repeats + 1):
                for index, case in enumerate(cases):
                    rotation = (repeat - 1 + index) % len(arms)
                    for arm in arms[rotation:] + arms[:rotation]:
                        if (case.id, repeat, arm) not in completed:
                            run_case(args, parent, case, arm, repeat, models)
        finally:
            blind = args.output / "blind.jsonl"
            if blind.exists():
                rows = blind.read_text().splitlines()
                random.SystemRandom().shuffle(rows)
                blind.write_text("\n".join(rows) + "\n")


def main() -> None:
    """Validate inputs and run the arms in alternating order."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--launcher", type=Path, required=True)
    parser.add_argument("--baseline-id", required=True)
    parser.add_argument("--candidate-id")
    parser.add_argument("--candidate-launcher", type=Path)
    parser.add_argument("--audit-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--split", choices=("development", "holdout"), required=True)
    parser.add_argument("--case", action="append", choices=[case.id for case in CASES])
    parser.add_argument(
        "--controls",
        action="store_true",
        help="Use baseline plus the three fixed-model diagnostics",
    )
    parser.add_argument("--turn-timeout", type=int, default=150)
    parser.add_argument(
        "--resume",
        action="store_true",
        help="Continue the same run at a recorded conversation boundary",
    )
    for tier in ("luna", "terra", "sol"):
        parser.add_argument(f"--{tier}", required=True)
    args = parser.parse_args()
    if sys.platform != "darwin" or os.environ.get("HERDR_ENV") != "1":
        parser.error("Run inside the managed MacBook's Herdr session")
    if not args.controls and not args.candidate_id:
        parser.error("The paired comparison needs a candidate build")
    if args.controls and args.split != "development":
        parser.error("Fixed-model diagnostics use the development split")
    if not all(os.environ.get(key) for key in PROVIDERS):
        parser.error("The active process has no LiteLLM gateway credential environment")
    args.launcher = args.launcher.resolve(strict=True)
    args.candidate_launcher = (args.candidate_launcher or args.launcher).resolve(
        strict=True
    )
    args.audit_dir = args.audit_dir.resolve(strict=True)
    args.output = args.output.resolve()
    os.umask(0o077)
    args.output.mkdir(mode=0o700, parents=True, exist_ok=True)
    models = {tier: getattr(args, tier) for tier in ("luna", "terra", "sol")}
    cases = [
        case
        for case in CASES
        if case.held_out == (args.split == "holdout")
        and (not args.case or case.id in args.case)
    ]
    if not cases:
        parser.error("No selected cases belong to this split")
    arms = (
        ("baseline", "luna", "terra", "sol")
        if args.controls
        else ("baseline", "candidate")
    )
    execute_plan(args, cases, arms, models)


if __name__ == "__main__":
    if len(sys.argv) == LAUNCH_ARG_COUNT and sys.argv[1] == "_launch":
        spawn_in_pane(sys.argv[2])
    else:
        main()
