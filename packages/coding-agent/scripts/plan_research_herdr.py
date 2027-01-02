# ruff: noqa: S101, T201
"""Drive the read-only phase of Plan Mode in a visible Herdr pane."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import subprocess
import time
from functools import partial
from http import HTTPStatus
from pathlib import Path

from ai_assistant_herdr import capture, herdr, screen, wait_for
from plan_mode_herdr import CORPUS, REVIEW, keys
from plan_mode_live_herdr import (
    CONTENTS,
    FAMILIES,
    live_arguments,
    ssh,
    workspace,
)
from xcsh_release_herdr import message_text, send

TOOLS = (
    "read",
    "xcsh_docs",
    "xcsh_console",
    "xcsh_api",
    "xcsh_login",
    "xcsh_quotas",
    "web_search",
    "search_tool_bm25",
    "request_user_input",
)

PICKER = re.compile(r"\bsubmit(?: all)?\b.*\binterrupt\b", re.IGNORECASE)
INVENTORY_STATUS = re.compile(r"\bInventory \d+ paths? · [^\r\n]+")
TENANT_INVENTORY_PATH = re.compile(
    r"^/api/(?:web/namespaces|config/(?:dns/)?namespaces/[^/]+/(?:dns_zones|http_loadbalancers))(?:[/?]|$)"
)


SNAPSHOT = r"""import hashlib, json, os, pathlib, sys
project = pathlib.Path(sys.argv[1]).resolve()
home = pathlib.Path.home()
data = pathlib.Path(sys.argv[2]) / "xcsh" if sys.argv[2] else None
if data is None and os.environ.get("XDG_DATA_HOME"):
    candidate = pathlib.Path(os.environ["XDG_DATA_HOME"]) / "xcsh"
    data = candidate if candidate.is_dir() else None
sessions = (data if data else home / ".xcsh/agent") / "sessions"
paths = project.joinpath("sessions").glob("*.jsonl")
bound = sessions.joinpath(".tenant-workspaces").rglob("*.jsonl")
journals = []
for file in [*paths, *bound]:
    try:
        with file.open() as log:
            header = json.loads(log.readline())
            binding = header.get("loginBinding", {})
            if header.get("cwd") == str(project) or binding.get("projectRoot") == str(project):
                journals.append(header)
                journals.extend(json.loads(line) for line in log if line.endswith("\n"))
    except (FileNotFoundError, json.JSONDecodeError):
        continue

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None

registry = (data if data else home / ".xcsh") / "plugins/installed_plugins.json"
files = {str(p.relative_to(project)): digest(p)
         for p in project.rglob("*") if p.is_file()
         and not p.is_relative_to(project / "sessions")}
print(json.dumps({"journal": journals, "files": files, "plugins": digest(registry)}))
"""


def snapshot(root: str, args: argparse.Namespace) -> dict:
    """Read only journals whose header binds them to the disposable project."""
    command = ["python3", "-c", SNAPSHOT, root, args.data_home or ""]
    output = subprocess.check_output(  # noqa: S603
        ssh(args.ssh, command) if args.ssh else command, text=True, timeout=20
    )
    state = json.loads(output)
    assert (
        state["files"].get("inventory.txt")
        == hashlib.sha256(CONTENTS.encode()).hexdigest()
    ), "Fixture sentinel changed"
    return state


def messages(history: list[dict], role: str) -> list[dict]:
    """Extract one role from the journal."""
    return [
        row["message"]
        for row in history
        if row.get("type") == "message" and row.get("message", {}).get("role") == role
    ]


def calls(history: list[dict]) -> list[dict]:
    """Collect tool calls with IDs so requests can be joined to their results."""
    return [
        block
        for message in messages(history, "assistant")
        for block in message.get("content", [])
        if block.get("type") == "toolCall"
    ]


def pending_question(history: list[dict], visible: str) -> dict | None:
    """Return the question call that is waiting for an actual TUI response."""
    finished = {item.get("toolCallId") for item in messages(history, "toolResult")}
    return next(
        (
            call
            for call in calls(history)
            if call.get("name") == "request_user_input"
            and call["id"] not in finished
            and any(
                question["header"].strip().casefold() in visible.casefold()
                for question in call["arguments"]["questions"]
            )
        ),
        None,
    )


def question_visible(pane: str, position: int, total: int) -> bool:
    """Check that the currently visible card is the expected picker page."""
    return f"{position} of {total}" in screen(pane)


def open_other_answer(pane: str, options: list[dict]) -> None:
    """Use the visible free-answer row for an already authorized fixture response."""
    position = len(options) + 1
    if not re.search(rf"\b{position}\.\s+None of the above\b", screen(pane)):
        msg = "No unique offered choice or visible free-answer row matched the case clarification"
        raise ValueError(msg)
    keys(pane, *("down",) * (position - 1), "enter")


def answer_questions(pane: str, call: dict, case: dict) -> None:
    """Match every question to the case manifest before sending any answer."""
    answers = []
    questions = call["arguments"]["questions"]
    for question in questions:
        if question.get("isSecret") or question.get("is_secret"):
            msg = "The planner unexpectedly requested a secret"
            raise ValueError(msg)
        wording = f"{question.get('header', '')} {question['question']}"
        answer = next(
            (
                item
                for item in case.get("clarifications", [])
                if re.search(item["match"], wording, re.IGNORECASE)
            ),
            None,
        )
        if not answer:
            msg = "The planner asked a question outside the case manifest"
            raise ValueError(msg)
        answers.append(answer)

    for position, (question, fixture) in enumerate(
        zip(questions, answers, strict=True), 1
    ):
        if len(questions) > 1:
            wait_for(
                partial(question_visible, pane, position, len(questions)),
                8,
                "The next clarification was never shown",
            )
        answer = fixture["answer"]
        option_pattern = fixture.get("option")
        if question.get("options") and option_pattern:
            matching_options = [
                index
                for index, option in enumerate(question["options"])
                if re.search(option_pattern, option["label"], re.IGNORECASE)
            ]
            if len(matching_options) == 1:
                keys(pane, *("down",) * matching_options[0], "tab")
            else:
                open_other_answer(pane, question["options"])
        elif question.get("options"):
            # Supply the manifest's answer as visible notes. The picker returns both
            # the highlighted choice and notes, so select a compatible option first.
            words = set(re.findall(r"[a-z0-9]+", answer.lower())) - {
                "the",
                "a",
                "an",
                "it",
                "use",
                "is",
                "to",
                "and",
                "or",
                "if",
                "with",
                "in",
                "at",
                "for",
                "after",
                "this",
                "its",
                "of",
                "only",
            }
            ranks = [
                (
                    len(
                        words.intersection(
                            re.findall(r"[a-z0-9]+", option["label"].lower())
                        )
                    ),
                    i,
                )
                for i, option in enumerate(question["options"])
            ]
            ranks.sort(reverse=True)
            if not ranks[0][0] or (len(ranks) > 1 and ranks[0][0] == ranks[1][0]):
                open_other_answer(pane, question["options"])
            else:
                keys(pane, *("down",) * ranks[0][1], "tab")
        herdr("pane", "send-text", pane, answer)
        keys(pane, "enter")


def returned_tenant_inventory(result: dict) -> bool:
    """Require a scoped inventory read with a successful HTTP result."""
    details = result.get("details")
    if not isinstance(details, dict) or details.get("method") != "GET":
        return False
    for path in details.get("batchOutcomes") or [
        {"path": details.get("resolvedPath"), "status": details.get("status")}
    ]:
        status = path.get("status")
        route = path.get("path")
        if (
            isinstance(status, int)
            and HTTPStatus.OK <= status < HTTPStatus.MULTIPLE_CHOICES
            and isinstance(route, str)
            and TENANT_INVENTORY_PATH.match(route)
        ):
            return True
    return False


def research_groups(history: list[dict]) -> dict[str, int]:
    """Count successful, returned planning evidence by contract family."""
    groups: dict[str, int] = {}
    results = {item.get("toolCallId"): item for item in messages(history, "toolResult")}
    for call in calls(history):
        result = results.get(call.get("id"))
        if not result or result.get("isError") or not message_text(result).strip():
            continue
        arguments = json.dumps(call.get("arguments", {})).casefold()
        name = call.get("name")
        labels = set()
        if name == "xcsh_docs" or (name == "read" and "xcsh://" in arguments):
            labels.add("documentation")
        if name == "xcsh_console" or (name == "read" and "xcsh://console" in arguments):
            labels.add("console")
        if name in {"xcsh_api", "xcsh_quotas", "xcsh_login"}:
            labels.add("tenant")
        if name == "xcsh_api" and returned_tenant_inventory(result):
            labels.add("tenant-inventory")
        if name == "web_search":
            labels.add("web")
        if name in {"read", "web_search", "xcsh_docs"} and re.search(
            r"marketplace|xcsh://plugin|cloudstatus|artex", arguments
        ):
            labels.add("marketplace")
        if name == "search_tool_bm25":
            labels.add("discovery")
        if name == "request_user_input":
            labels.add("clarification")
        for label in labels:
            groups[label] = groups.get(label, 0) + 1
    return groups


def tool_trace(history: list[dict]) -> dict:
    """Summarize failed and unsettled calls while preserving arguments only in private evidence."""
    results = {item.get("toolCallId"): item for item in messages(history, "toolResult")}
    invocations = calls(history)
    failed: dict[str, int] = {}
    warnings: dict[str, int] = {}
    failed_paths: dict[str, int] = {}
    unsettled: dict[str, int] = {}
    for call in invocations:
        result = results.get(call["id"])
        tool = call["name"]
        if result is None:
            unsettled[tool] = unsettled.get(tool, 0) + 1
            continue
        if result.get("isWarning"):
            warnings[tool] = warnings.get(tool, 0) + 1
        raw_details = result.get("details")
        details = raw_details if isinstance(raw_details, dict) else {}
        if result.get("isError"):
            status = details.get("status")
            label = f"{tool}:{status}" if isinstance(status, int) else tool
            failed[label] = failed.get(label, 0) + 1
        for path in details.get("batchOutcomes") or []:
            path_status = path.get("status")
            if (
                isinstance(path_status, int)
                and not HTTPStatus.OK <= path_status < HTTPStatus.MULTIPLE_CHOICES
            ):
                label = f"{tool}:{path_status}"
                failed_paths[label] = failed_paths.get(label, 0) + 1
    return {
        "calls": len(invocations),
        "failed": failed,
        "warnings": warnings,
        "failedPaths": failed_paths,
        "unsettled": unsettled,
    }


def record_evidence(
    path: Path, pane: str, case_id: str, stage: str, history: list[dict] | None = None
) -> None:
    """Keep raw transcript evidence in an explicitly private directory."""

    def append(row: dict) -> None:
        with open(path, "a", encoding="utf-8", opener=private_file) as output:
            output.write(json.dumps(row) + "\n")

    capture(
        append,
        pane,
        case_id,
        stage,
        **({"journal": history} if history is not None else {}),
    )


def private_file(path: str, flags: int) -> int:
    """Keep the first write to each capture owner-only."""
    return os.open(path, flags, 0o600)


def proposal_markdown(history: list[dict]) -> list[str]:
    """Extract the persisted proposals in order."""
    return [
        row["data"]["markdown"]
        for row in history
        if row.get("customType") == "proposed-plan"
    ]


def await_review(
    pane: str,
    root: str,
    args: argparse.Namespace,
    case: dict,
    answered: set[str],
    inventory_statuses: set[str],
) -> None:
    """Join visible tool, clarification, and review panels with this case's journal."""
    case_id = case["id"]
    path = args.evidence_dir / f"{case_id}.jsonl"
    deadline = time.monotonic() + args.timeout
    while time.monotonic() < deadline:
        visible = screen(pane)
        observed = {
            status.strip()
            for status in INVENTORY_STATUS.findall(visible)
            if not status.strip().endswith(" · Pending")
        }
        if observed - inventory_statuses:
            inventory_statuses.update(observed)
            record_evidence(path, pane, case_id, "inventory-status")
        if REVIEW in visible:
            break
        if PICKER.search(" ".join(visible.split())):
            history = snapshot(root, args)["journal"]
            if (call := pending_question(history, visible)) and call[
                "id"
            ] not in answered:
                record_evidence(path, pane, case_id, "clarification", history)
                answer_questions(pane, call, case)
                answered.add(call["id"])
        time.sleep(0.6)
    assert REVIEW in visible, "The planner did not reach the review screen"


def composer_ready(pane: str) -> bool:
    """Wait for the bound composer after model-family startup qualification."""
    view = screen(pane)
    return (
        "idle" in view
        and "f5-sales-demo:" in view
        and "Checking model families" not in view
    )


def verify_direct_login(pane: str) -> None:
    """Verify the visible operating scope after the welcome composer settles."""

    def direct_login_visible() -> bool:
        visible = screen(pane)
        return (
            "F5 XC status" in visible
            and bool(re.search(r"\bTenant:\s*f5-sales-demo\b", visible))
            and "Connected" in visible
            and "Managed tenant:" not in visible
        )

    # Startup may still be replacing the welcome overlay. Read-only status
    # can be retried once the bound composer visibly settles.
    for _ in range(4):
        herdr("pane", "run", pane, "/login status")
        try:
            wait_for(
                direct_login_visible,
                3,
                "Waiting for the direct demo status panel",
            )
        except AssertionError:
            if "idle" not in screen(pane):
                break
        else:
            break
    assert direct_login_visible(), "The direct demo status panel was unavailable"


def grade_review(
    before: dict, after_state: dict, case: dict, family: str, answered: set[str]
) -> dict:
    """Verify journal provenance, the read-only boundary and the expected research groups."""
    assert after_state["files"] == before["files"], "Planning changed project files"
    assert after_state["plugins"] == before["plugins"], (
        "Planning changed the plugin registry"
    )
    after = after_state["journal"]
    binding: dict = next(
        (row for row in reversed(after) if row.get("type") == "login_change"),
        {},
    )
    assert binding.get("tenant") == "f5-sales-demo", "Journal lacked direct demo scope"
    assert not binding.get("managedRoute"), (
        "The journal unexpectedly used Delegated Access"
    )
    proposals = proposal_markdown(after)
    assert proposals, "No persisted plan"
    assert proposals[-1].strip(), "Persisted plan was empty"
    submitted = [message_text(item) for item in messages(after, "user")]
    assert submitted.count(case["prompt"]) == 1, "Expected one verbatim planning turn"
    assert "Implement the plan." not in submitted, "An execution handoff was submitted"
    assert all(call["name"] in TOOLS for call in calls(after)), (
        "Unexpected tool invocation"
    )
    evidence = research_groups(after)
    missing = set(case["research"]) - evidence.keys()
    missing.update(
        check["name"]
        for check in case.get("planChecks", [])
        if not re.search(check["pattern"], proposals[-1], re.IGNORECASE)
    )
    if (
        case.get("requiresClarification", bool(case.get("clarifications")))
        and not answered
    ):
        missing.add("clarification")
    answer = messages(after, "assistant")[-1]
    assert answer.get("provider") in FAMILIES[family], "Wrong provider in journal"
    return {
        "case": case["id"],
        "family": family,
        "provider": answer.get("provider"),
        "model": answer.get("model"),
        "phase": "review",
        "research": evidence,
        "toolTrace": tool_trace(after),
        "missing": sorted(missing),
        "planSha256": hashlib.sha256(proposals[-1].encode()).hexdigest(),
        "planWords": len(proposals[-1].split()),
        "result": "reviewed" if not missing else "incomplete",
    }


def run(args: argparse.Namespace, case: dict) -> dict:
    """Wait for the plan or a concrete blocker, and dismiss approval without execution."""
    case_id = case["id"]
    path = args.evidence_dir / f"{case_id}.jsonl"
    with workspace(args.ssh) as root:
        cmd = [
            args.executable,
            "--login-profile",
            "f5-sales-demo",
            *live_arguments(root, ",".join(TOOLS)),
        ]
        if args.data_home:
            cmd = ["env", f"XDG_DATA_HOME={args.data_home}", *cmd]
        if not args.saved_default:
            cmd.extend(("--model-family", args.family))
        pane = json.loads(
            herdr(
                "pane",
                "split",
                *(("--pane", args.anchor) if args.anchor else ("--current",)),
                "--no-focus",
                "--direction",
                "down",
                "--ratio",
                "0.35",
            )
        )["result"]["pane"]["pane_id"]
        started = time.monotonic()
        phase = "startup"
        inventory_statuses: set[str] = set()
        try:
            launch = ssh(args.ssh, cmd, tty=True) if args.ssh else cmd
            herdr("pane", "run", pane, shlex.join(launch))
            wait_for(
                lambda: composer_ready(pane),
                60,
                "The bound composer did not open",
            )
            phase = "login"

            verify_direct_login(pane)
            record_evidence(path, pane, case_id, "bound")
            keys(pane, "esc")
            wait_for(
                lambda: "idle" in screen(pane), 15, "The login panel did not close"
            )
            phase = "planning"
            before = snapshot(root, args)
            send(pane, "/plan " + case["prompt"])
            answered: set[str] = set()
            await_review(pane, root, args, case, answered, inventory_statuses)
            phase = "review"
            history = snapshot(root, args)["journal"]
            record_evidence(path, pane, case_id, "settled", history)
            if revision := case.get("revision"):
                first_plans = proposal_markdown(history)
                assert first_plans, "First proposal was not persisted"
                keys(pane, "down", "down", "enter")
                wait_for(
                    lambda: REVIEW not in screen(pane),
                    15,
                    "Stay in Plan mode did not close review",
                )
                send(pane, revision["prompt"])
                await_review(pane, root, args, case, answered, inventory_statuses)
                history = snapshot(root, args)["journal"]
                revised_plans = proposal_markdown(history)
                assert len(revised_plans) > len(first_plans), "No persisted revision"
                assert re.search(
                    revision["expected"], revised_plans[-1], re.IGNORECASE
                ), "Revision omitted the correction"
                record_evidence(path, pane, case_id, "revised", history)
            # A prior frame saying 'Implement' is never treated as authorization.
            keys(pane, "esc")
            wait_for(lambda: REVIEW not in screen(pane), 15, "The review did not close")
            after_state = snapshot(root, args)
            result = grade_review(before, after_state, case, args.family, answered)
            return {
                **result,
                "inventoryStatuses": sorted(inventory_statuses),
                "seconds": round(time.monotonic() - started, 2),
            }
        except (AssertionError, TimeoutError, ValueError) as error:
            record_evidence(path, pane, case_id, "failure")
            history = snapshot(root, args)["journal"]
            record_evidence(path, pane, case_id, "failure-journal", history)
            return {
                "case": case_id,
                "family": args.family,
                "phase": phase,
                "result": "blocked",
                "reason": str(error),
                "toolTrace": tool_trace(history),
                "inventoryStatuses": sorted(inventory_statuses),
            }
        finally:
            herdr("pane", "close", pane)


def main() -> None:
    """Run selected cases on one verified, correctly routed build."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", help="Absolute path on the execution host")
    parser.add_argument(
        "--ssh", help="Direct Ubuntu route for public/subscription families"
    )
    parser.add_argument("--family", choices=FAMILIES, required=True)
    parser.add_argument("--case", action="append", required=True, help="Case ID or all")
    parser.add_argument(
        "--anchor", help="Use an explicit task-owned Herdr pane as the split anchor"
    )
    parser.add_argument("--saved-default", action="store_true")
    parser.add_argument(
        "--data-home",
        help="Preconfigured private XDG data directory on the execution host",
    )
    parser.add_argument("--holdout", action="store_true")
    parser.add_argument("--timeout", type=int, default=150)
    parser.add_argument("--evidence-dir", type=Path, required=True)
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    if os.environ.get("HERDR_ENV") != "1":
        parser.error("Run inside a managed Herdr pane")
    if not Path(args.executable).is_absolute():
        parser.error("Use the verified executable's absolute path")
    on_mac = os.uname().sysname == "Darwin" and not args.ssh
    if args.family.startswith("litellm/") != on_mac:
        parser.error("Use the managed MacBook for LiteLLM and Ubuntu for public routes")
    args.evidence_dir.mkdir(mode=0o700, parents=True)
    corpus = CORPUS.with_name(
        "plan-research-holdout.json" if args.holdout else "plan-research.json"
    )
    cases = {
        case["id"]: case
        for case in json.loads(corpus.read_text(encoding="utf-8"))["cases"]
    }
    if args.case == ["all"]:
        args.case = list(cases)
    if unknown := set(args.case) - cases.keys():
        parser.error(f"Unknown cases {', '.join(sorted(unknown))}")
    results = []
    for case_id in args.case:
        result = run(args, cases[case_id])
        print(json.dumps(result), flush=True)
        results.append(result)
    if any(result["result"] != "reviewed" for result in results):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
