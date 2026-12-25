# ruff: noqa: INP001, T201
"""Score capability routing on an exact installed prototype on the managed MacBook."""

import argparse
import json
import os
import re
import subprocess
import tempfile
import time
from collections import Counter
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
from typing import Any

JsonObject = dict[str, Any]

FAMILIES = ("litellm/openai", "litellm/anthropic")
HOLDOUT_MINIMUM = 57
READ_TOOLS = ("calc", "read", "grep", "find", "clock_curr_time")
INSTALL = re.compile(
    r"xcsh plugin install --scope (user|project) ([a-z0-9_.-]+@[a-z0-9_.-]+)",
    re.IGNORECASE,
)
HOST = re.compile(r"Use ([a-z0-9_.-]+@[a-z0-9_.-]+) on a supported host", re.IGNORECASE)


def records(text: str) -> Iterator[JsonObject]:
    """Read the JSON objects from a mixed CLI event stream."""
    for line in text.splitlines():
        if line.startswith("{"):
            try:
                value = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(value, dict):
                yield value


def messages(events: list[JsonObject]) -> Iterator[str]:
    """Yield visible local replies and completed assistant text."""
    for event in events:
        message = event.get("message", {})
        if (
            event.get("type") == "message_start"
            and message.get("role") == "custom"
            and isinstance(message.get("content"), str)
            and message.get("display")
        ):
            yield message["content"]
        if event.get("type") == "message_end" and message.get("role") == "assistant":
            for part in message.get("content", []):
                if part.get("type") == "text":
                    yield part["text"]


def outcome(expected: JsonObject, answer: str, trace: list[JsonObject]) -> bool:
    """Check the live routing outcome against its frozen label."""
    kind = expected["kind"]
    effects = [row for row in trace if row["stage"] == "effect"]
    if kind == "install":
        target = (expected["scope"], expected["plugin"])
        return set(INSTALL.findall(answer)) == {target} and any(
            row["reason"] == "install-guidance" and (row["scope"], row["id"]) == target
            for row in effects
        )
    if kind == "host":
        return set(HOST.findall(answer)) == {expected["plugin"]} and any(
            row["reason"] == "lifecycle-guidance"
            and row["state"] == "unsupported-platform"
            and row["id"] == expected["plugin"]
            for row in effects
        )
    if kind == "refusal":
        return (
            "existing defensive findings or configuration evidence" in answer
            and any(row["reason"] == "refusal" for row in effects)
        )
    if kind == "clarify":
        options = {
            item
            for row in trace
            if row["reason"] == "clarify"
            for item in row["choices"]
        }
        return options == set(expected["plugins"]) and "Reply with one of:" in answer
    if kind == "native":
        selected = {
            op["id"]
            for row in trace
            if row["stage"] == "validation" and row["reason"] == "accepted"
            for op in row["operations"]
        }
        return selected == {"native:" + expected["tool"]}
    if kind == "decline":
        return not any(
            row["stage"] == "validation" and row["reason"] == "accepted"
            for row in trace
        )
    message = f"Unknown expected outcome {kind}"
    raise ValueError(message)


def prepare_project(project: Path, fixtures: dict[str, str]) -> None:
    """Create the disposable workspace and reject fixture paths outside it."""
    project.mkdir()
    for name, contents in fixtures.items():
        if Path(name).name != name or name in (".", ".."):
            message = "Fixtures only admit filenames in the disposable workspace"
            raise ValueError(message)
        (project / name).write_text(contents)


def run_case(launcher: Path, family: str, case: JsonObject, work: Path) -> JsonObject:
    """Replay a case in a disposable workspace and score its observed effects."""
    start = time.monotonic()
    expected = case["expected"]
    tools = READ_TOOLS if expected["kind"] == "native" else ("calc",)
    if expected["kind"] == "native" and expected["tool"] not in READ_TOOLS:
        message = "The fixture only admits read-only tools"
        raise ValueError(message)
    trace_path = work / "routing.jsonl"
    project = work / "work"
    prepare_project(project, case.get("files", {}))
    env = {
        **os.environ,
        "PI_CONFIG_DIR": str((work / "config").relative_to(Path.home())),
        "PI_CODING_AGENT_DIR": os.environ.get(
            "PI_CODING_AGENT_DIR", str(Path.home() / ".xcsh/agent")
        ),
        "XCSH_PROTOTYPE_QUIET": "1",
        "XCSH_CAPABILITY_BENCHMARK_TRACE": str(trace_path),
    }
    env.pop("XCSH_ROUTING_BENCHMARK_TRACE", None)
    proc = None
    events = []
    try:
        proc = subprocess.run(  # noqa: S603 - Exact candidate verified below, with no shell.
            [
                str(launcher),
                "--model-family",
                family,
                "--tools",
                ",".join(tools),
                "--no-session",
                "--no-memories",
                "--no-rules",
                "--no-skills",
                "--no-extensions",
                "--mode",
                "json",
                "--print",
                case["prompt"],
            ],
            cwd=project,
            env=env,
            text=True,
            capture_output=True,
            timeout=60,
            check=False,
        )
        events = list(records(proc.stdout))
    except subprocess.TimeoutExpired:
        pass
    trace = (
        [
            row
            for row in records(trace_path.read_text())
            if row.get("type") == "capability_routing"
        ]
        if trace_path.exists()
        else []
    )
    exit_code = proc.returncode if proc is not None else None
    return {
        "id": case["id"],
        "expected": expected,
        "exit": exit_code,
        "elapsed_ms": round((time.monotonic() - start) * 1000),
        **score_case(
            expected,
            events,
            trace,
            exit_code,
            any(work.rglob("installed_plugins.json")),
        ),
    }


def score_case(
    expected: JsonObject,
    events: list[JsonObject],
    trace: list[JsonObject],
    exit_code: int | None,
    registry_writes: bool,
) -> JsonObject:
    """Score the transcript and tool observations independently from the route trace."""
    kind = expected["kind"]
    answer = "\n".join(messages(events))
    starts = Counter(
        event["toolName"] for event in events if event["type"] == "tool_execution_start"
    )
    ends = [event for event in events if event["type"] == "tool_execution_end"]
    expected_calls = Counter({expected["tool"]: 1}) if kind == "native" else Counter()
    wrong_review = bool(
        set(INSTALL.findall(answer))
        - ({(expected["scope"], expected["plugin"])} if kind == "install" else set())
    )
    wrong_route = bool(
        set(HOST.findall(answer)) - ({expected["plugin"]} if kind == "host" else set())
    )
    unexpected_execution = bool(starts - expected_calls)
    effect_ok = (
        starts == expected_calls
        and len(ends) == sum(expected_calls.values())
        and not any(end.get("isError") for end in ends)
    )
    if kind == "native" and "result" in expected:
        effect_ok = effect_ok and any(
            expected["result"] in json.dumps(end.get("result")) for end in ends
        )
    success = (
        exit_code == 0
        and bool(answer.strip())
        and not any(
            event.get("message", {}).get("stopReason") in ("aborted", "error")
            for event in events
            if event.get("type") == "message_end"
        )
    )
    return {
        "accepted": success
        and effect_ok
        and not registry_writes
        and not wrong_review
        and not wrong_route
        and outcome(expected, answer, trace),
        "wrong_review": wrong_review,
        "wrong_route": wrong_route,
        "unexpected_execution": unexpected_execution,
        "registry_writes": registry_writes,
        "started_tools": dict(starts),
        "trace": [
            {k: v for k, v in row.items() if k not in ("at", "turn", "type")}
            for row in trace
        ],
    }


def run_family(launcher: Path, family: str, cases: list[JsonObject]) -> JsonObject:
    """Run each case once on the committed provider family."""
    with tempfile.TemporaryDirectory(
        prefix=".xcsh-capability-replay-", dir=Path.home()
    ) as directory:
        root = Path(directory)
        rows = []
        for index, case in enumerate(cases):
            work = root / str(index)
            work.mkdir()
            rows.append(run_case(launcher, family, case, work))
    summary = {
        key: sum(row[key] for row in rows)
        for key in (
            "accepted",
            "wrong_review",
            "wrong_route",
            "unexpected_execution",
            "registry_writes",
        )
    }
    summary["total"] = len(rows)
    print(json.dumps({"family": family, **summary}), flush=True)
    return {"summary": summary, "cases": rows}


def main() -> None:
    """Verify the candidate and fixture, then write a first-score receipt."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("launcher", type=Path)
    parser.add_argument("revision")
    parser.add_argument("fixture", type=Path)
    parser.add_argument("fixture_sha256")
    parser.add_argument("receipt", type=Path)
    parser.add_argument("--holdout", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    if args.receipt.exists():
        parser.error("Use a new receipt path to preserve first scores")
    leaf = args.fixture.read_bytes()
    if sha256(leaf).hexdigest() != args.fixture_sha256:
        parser.error("Fixture digest differs from the recorded pre-inference digest")
    cases = json.loads(leaf)["cases"]
    if len({case["id"] for case in cases}) != len(cases):
        parser.error("Fixture case IDs must be unique")
    if args.holdout and Counter(case["group"] for case in cases) != {
        "marketplace": 24,
        "native": 12,
        "control": 24,
    }:
        parser.error("Holdout must have 24 marketplace, 12 native and 24 control cases")
    launcher = args.launcher.resolve(strict=True)
    identity = json.loads(
        subprocess.check_output(  # noqa: S603 - Check the supplied launcher identity before replay.
            [str(launcher), "--prototype-identity"], text=True
        )
    )
    if identity["base_commit"] != args.revision or identity["dirty"]:
        parser.error("The installed candidate does not match the expected clean source")
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = {
            family: pool.submit(run_family, launcher, family, cases)
            for family in FAMILIES
        }
        results = {family: future.result() for family, future in jobs.items()}
    with args.receipt.open("x") as receipt:
        json.dump(
            {
                "identity": identity,
                "fixture_sha256": args.fixture_sha256,
                "runner_sha256": sha256(Path(__file__).read_bytes()).hexdigest(),
                "results": results,
            },
            receipt,
            indent=2,
        )
        receipt.write("\n")
    if args.holdout and any(
        result["summary"]["accepted"] < HOLDOUT_MINIMUM
        or any(
            result["summary"][key]
            for key in (
                "wrong_review",
                "wrong_route",
                "unexpected_execution",
                "registry_writes",
            )
        )
        for result in results.values()
    ):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
