"""Exercise the installed XC API conversation catalog in a managed Herdr pane."""

# The catalog and wire values are dynamic JSON from the CLI and XC API.
# ruff: noqa: ANN001, ANN002, ANN201, ANN202, PLR2004
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import platform
import re
import shlex
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime
from functools import partial
from pathlib import Path
from urllib.parse import urlsplit

from .common import AcceptanceError, Json, compact, require, text_content, write_json
from .quota import configure_litellm
from .xc_api_live_lab import (
    NAME,
    AuditAttributionTurn,
    AuditRecordsTurn,
    CompoundAuditTurn,
    Lab,
    UnavailableError,
    answer_fact_count,
    command,
    exact,
    expanded_card_has_evidence,
    require_live,
    utc,
)
from .xc_api_prompts import LIVE_CONVERSATIONS
from .xc_audit_live_proof import audit_records_verified, compound_audit_verified


def herdr(*args):
    """Target only the existing, explicitly bound Herdr server."""
    return command("herdr", *args)


def wait(predicate, seconds, reason, *, interval=0.2):
    """Wait for an observable result within one stage."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if result := predicate():
            return result
        time.sleep(interval)
    raise AcceptanceError(reason)


def read_entries(path):
    """Ignore only the last incomplete line of a journal being appended."""
    if not path.exists():
        return []
    data = path.read_text()
    lines = data.splitlines()
    return [json.loads(line) for line in (lines if data.endswith("\n") else lines[:-1])]


def bound_journal(root, lab):
    """Find the fresh local journal with the verified saved binding and namespace."""
    matches = []
    for path in root.rglob("*.jsonl"):
        entries = read_entries(path)
        if not entries or entries[0].get("type") != "session":
            continue
        selected: Json = next(
            (
                entry
                for entry in reversed(entries)
                if entry.get("type") == "context_change"
            ),
            {},
        )
        binding = (
            selected.get("contextBinding") or entries[0].get("contextBinding") or {}
        )
        if (
            binding.get("profileId") == lab.profile_id
            and binding.get("origin") == lab.origin
            and binding.get("tenant", {}).get("kind") == "operating"
            and selected.get("namespace") == lab.ns
        ):
            require(
                path.resolve().is_relative_to(root),
                "journal path escaped the task directory",
            )
            matches.append(path)
    return matches[0] if len(matches) == 1 else None


def settled_entries(pane, journal, offset, submitted, *, journal_fallback=False):
    """Require the fresh journal outcome and a settled Herdr pane."""
    entries = read_entries(journal)[offset:]
    messages = [entry["message"] for entry in entries if entry.get("type") == "message"]
    if (
        not messages
        or messages[0].get("role") != "user"
        or text_content(messages[0]) != submitted
    ):
        return None
    last = messages[-1]
    if last.get("role") != "assistant" or last.get("stopReason") not in (
        "stop",
        "error",
        "aborted",
        "length",
    ):
        return None
    state = json.loads(herdr("pane", "get", pane))["result"]["pane"].get("agent_status")
    if (
        journal_fallback
        and state in (None, "unknown")
        and sum(message.get("role") == "user" for message in messages) == 1
    ):
        # Match the terminal assistant record to the exact submitted user record.
        records = [entry for entry in entries if entry.get("type") == "message"]
        start, end = records[0], records[-1]
        ancestry = {
            entry["id"]: entry.get("parentId") for entry in entries if "id" in entry
        }
        cursor = end.get("parentId")
        while cursor in ancestry:
            if cursor == start.get("id"):
                return entries
            cursor = ancestry.pop(cursor)
    return entries if state in ("idle", "done") else None


def screen(pane, source="visible"):
    """Read the rendered viewport without emitting tenant text to the caller."""
    options = [] if source == "visible" else ["--lines", "120"]
    raw = herdr(
        "pane", "read", pane, "--source", source, "--format", "text", "--raw", *options
    )
    return re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", raw)


def check_cards(pane, results, cursors, *, mutation_label=None):
    """Inspect collapsed and expanded cards by their painted disclosure controls."""
    certificate_cards = any(
        (result.get("details") or {}).get("certificateProvisioning")
        for result in results
    )
    for index, result in enumerate(reversed(results)):
        detail = result.get("details") or {}
        certificate = detail.get("certificateProvisioning")
        write = mutation_label and detail.get("method") != "GET"
        if index:
            herdr("pane", "send-keys", pane, "shift+tab" if certificate_cards else "up")
        key = "ctrl+o" if index == 0 else "enter"
        if write:
            require(
                mutation_label in screen(pane),
                "collapsed XC card omitted the mutation outcome",
            )
        herdr("pane", "send-keys", pane, key)
        opened = wait(
            lambda: snapshot_with(pane, ("Hide details", "▾")),
            5,
            "expanded XC card not visible",
        )
        required = detail.get("requestId")
        if not required:
            required = (
                "Per-path inventory"
                if detail.get("batchOutcomes")
                else "Requested operation"
            )

        audit = bool(detail.get("audit"))

        has_evidence = partial(
            expanded_card_has_evidence,
            required=required,
            audit=audit,
            certificate=certificate,
            write=write,
        )
        seen = opened
        for _ in range(12):
            require(
                all(cursor not in seen for cursor in cursors),
                "expanded card exposed a continuation value",
            )
            if has_evidence(seen):
                break
            previous = screen(pane)
            herdr("pane", "send-keys", pane, "pagedown")
            try:
                changed = wait(
                    lambda previous=previous: (
                        current if (current := screen(pane)) != previous else None
                    ),
                    1,
                    "card paging did not advance",
                )
            except AcceptanceError:
                break
            seen += changed
        require(
            has_evidence(seen),
            "expanded XC card omitted request or Before, Write and After evidence",
        )
        herdr("pane", "send-keys", pane, "ctrl+o" if index == 0 else "enter")
        closed = wait(
            lambda: snapshot_with(pane, ("Show details", "▸")),
            5,
            "XC card did not return to collapsed state",
        )
        require(
            all(cursor not in closed for cursor in cursors),
            "collapsed card exposed a cursor",
        )
    if results:
        herdr("pane", "send-keys", pane, "esc")


def snapshot_with(pane, labels):
    """Wait for an actual painted disclosure control."""
    visible = screen(pane)
    return visible if any(label in visible for label in labels) else None


def dispatch_observed(entry, results, *, exact_path=False):
    """Check direct, composed and batch observations against journal metadata."""
    for message in results:
        detail = message.get("details") or {}
        audit = detail.get("audit") or {}
        nearby = audit.get("nearby") or []
        sources = [
            detail,
            *(detail.get("batchOutcomes") or []),
            *((detail.get("traffic") or {}).get("sources") or []),
            *((detail.get("trace") or {}).get("sources") or []),
            *((detail.get("trace") or {}).get("configuration") or []),
            *(audit.get("pages") or []),
            *(page for summary in nearby for page in summary.get("pages", [])),
            *(
                receipt
                for summary in nearby
                for receipt in summary.get("relationships", {}).get("reads", [])
            ),
        ]
        for source in sources:
            path = urlsplit(
                source.get("resolvedPath")
                or source.get("path")
                or source.get("url")
                or ""
            ).path
            if (
                entry.get("requestId")
                and (source.get("requestId") or source.get("readId"))
                == entry["requestId"]
                and source.get("status", source.get("httpStatus")) == entry["status"]
                and (not exact_path or path == urlsplit(entry["path"]).path)
            ):
                return True
            if (
                not entry.get("requestId")
                and source.get("status") == entry["status"]
                and urlsplit(
                    source.get("resolvedPath") or source.get("path") or ""
                ).path
                == urlsplit(entry["path"]).path
            ):
                return True
    return False


def check_requests(turn, answer, actual, earlier, results):
    """Correlate wire evidence before using it to verify later answers."""
    if turn.no_dispatch:
        require(
            not actual, "request dispatched on a clarification or scope-boundary turn"
        )
    if turn.scope:
        require(
            all(
                f"/namespaces/{turn.scope}/" in urlsplit(entry["path"]).path
                for entry in actual
            ),
            "request left the verified namespace",
        )
    if turn.exact_requests:
        require(
            len(actual) == len(turn.requests)
            and all(
                expected.matches(entry)
                for expected, entry in zip(turn.requests, actual, strict=True)
            ),
            "compound request sequence, filters or status differed from the independent reads",
        )
        identities = {entry.get("requestId") for entry in actual}
        require(
            None not in identities
            and "" not in identities
            and len(identities) == len(actual)
            and not identities.intersection(
                entry.get("requestId") for entry in earlier
            ),
            "compound requests must have distinct fresh wire IDs",
        )
        require(
            all(dispatch_observed(entry, results, exact_path=True) for entry in actual),
            "compound wire evidence did not match the journal path, result and request ID",
        )
        for index, entry in enumerate(actual):
            check_audit_cursor(entry, [*earlier, *actual[:index]])
        return
    pool = [*actual, *earlier] if turn.reuse else list(actual)
    for expected in turn.requests:
        accepted = (expected, *turn.alternative_requests)
        observed = next(
            (
                entry
                for entry in pool
                if "path" in entry and any(item.matches(entry) for item in accepted)
            ),
            None,
        )
        if observed is None:
            exhausted = (
                turn.audit_total is not None
                and expected.path.endswith("/audit_logs/scroll")
                and any(
                    entry.get("auditComplete") == turn.audit_total for entry in earlier
                )
                and re.search(
                    r"exhausted|no (?:additional|further|more|next)|end of",
                    answer,
                    re.IGNORECASE,
                )
            )
            require(exhausted, "expected scoped API request, filters or status missing")
            continue
        if observed in actual:
            require(
                dispatch_observed(observed, results),
                "XC wire result did not correlate with the journal",
            )
        pool = [
            entry
            for entry in pool
            if entry is not observed
            and (
                not observed.get("requestId")
                or entry.get("requestId") != observed["requestId"]
            )
        ]
        check_audit_cursor(observed, earlier)


def check_audit_cursor(observation, prior):
    """Require a continuation to use a cursor issued in the same namespace."""
    path = urlsplit(observation["path"]).path
    if path.endswith("/audit_logs/scroll"):
        cursor = (observation.get("body") or {}).get("scroll_id")
        require(
            cursor
            and any(
                entry.get("cursor") == cursor
                and urlsplit(entry.get("path", "")).path
                in (path.removesuffix("/scroll"), path)
                for entry in prior
            ),
            "audit continuation did not use the previous scoped cursor",
        )


def retain_verified_requests(earlier, actual, results):
    """Remember verified API evidence even when a later answer or display check fails."""
    earlier.extend(entry for entry in actual if dispatch_observed(entry, results))
    for result in results:
        detail = result.get("details") or {}
        audit = detail.get("audit") or {}
        if (
            audit.get("coverage") == "complete"
            and str(audit.get("matching", "")).isdigit()
        ):
            total = int(audit["matching"])
            if audit.get("scanned") == total:
                earlier.append({"auditComplete": total})
        if not audit and str(detail.get("resolvedPath", "")).endswith("/audit_logs"):
            blocks = text_content(result).split("\n\n", 2)
            if len(blocks) < 2:
                continue
            with contextlib.suppress(ValueError, TypeError, AttributeError):
                page = json.loads(blocks[1])
                if not page.get("scroll_id") and len(page.get("logs", [])) == int(
                    page.get("total_hits", -1)
                ):
                    earlier.append({"auditComplete": int(page["total_hits"])})


def audit_actor_verified(expected, answer, results):
    """Accept the original account or its event-bound privacy label."""
    for result in results:
        audit = (result.get("details") or {}).get("audit") or {}
        changes = (
            audit.get("changes", [])
            if expected.location == "changes"
            else [
                item
                for nearby in audit.get("nearby", [])
                for item in nearby.get(expected.location, [])
            ]
        )
        for change in changes:
            if (
                change.get("reference") != expected.reference
                or change.get("outcome") != "successful"
            ):
                continue
            label = change.get("actor")
            if not isinstance(label, str):
                continue
            if label != expected.account and not re.fullmatch(r"#[A-Z0-9]{4}#", label):
                continue
            if any(
                re.search(exact(value), answer, re.IGNORECASE)
                for value in (label, expected.account)
            ):
                return True
    return False


def verify_audit_assertions(pane, turn, answer, calls, actual, results):
    """Require audit-specific facts in addition to the general wire and display checks."""
    checks = {}
    if isinstance(turn, CompoundAuditTurn):
        require(
            compound_audit_verified(turn.compound_audit, calls, actual, results),
            "structured activity did not prove the full compound filter and expected matching events",
        )
        checks["compoundAudit"] = True
    if isinstance(turn, AuditRecordsTurn):
        wait(
            lambda: audit_records_verified(
                turn.audit_records,
                actual,
                results,
                answer,
                screen(pane, "recent-unwrapped"),
            ),
            5,
            "verified USER aggregation buckets or coverage differed from the independent read",
        )
        require(
            re.search(rf"\b{turn.audit_records.coverage}\b", answer, re.IGNORECASE),
            "answer omitted the verified bucket coverage",
        )
        checks["auditRecords"] = True
    return checks


def turn_result(pane, prompt, turn, entries, wire, earlier):
    """Require a distinct, settled turn, verified requests, answer and rendered evidence."""
    messages = [entry["message"] for entry in entries if entry.get("type") == "message"]
    users = [message for message in messages if message.get("role") == "user"]
    require(
        len(users) == 1 and text_content(users[0]) == prompt,
        "journal did not record exactly the submitted prompt",
    )
    require(
        not any(entry.get("type") == "context_change" for entry in entries),
        "journal changed scope during the turn",
    )
    require(
        messages[-1].get("role") == "assistant"
        and messages[-1].get("stopReason") == "stop",
        "model turn did not complete normally",
    )
    answer = text_content(messages[-1])
    require(answer.strip(), "assistant answer is empty")
    results = [
        message
        for message in messages
        if message.get("role") == "toolResult" and message.get("toolName") == "xcsh_api"
    ]
    calls = [
        part
        for message in messages
        if message.get("role") == "assistant"
        for part in message.get("content", [])
        if part.get("type") == "toolCall" and part.get("name") == "xcsh_api"
    ]
    require(
        {part["id"] for part in calls}
        == {message["toolCallId"] for message in results},
        "XC tool calls and results did not correlate",
    )
    actual = [entry for entry in wire if not entry.get("blocked")]
    require(
        not turn.exact_requests or len(actual) == len(wire),
        "compound turn attempted a request outside its fixture scope",
    )
    check_requests(turn, answer, actual, earlier, results)
    audit_checks = verify_audit_assertions(pane, turn, answer, calls, actual, results)
    if turn.scope:
        require(
            all(dispatch_observed(entry, results) for entry in actual),
            "a scoped request receipt is missing",
        )
        require(
            not any(entry.get("blocked") for entry in wire),
            "the model attempted a request outside its admitted scope",
        )
    retain_verified_requests(earlier, actual, results)
    if not isinstance(turn, AuditRecordsTurn):
        tail = " ".join(compact(answer).split()[-9:])
        wait(
            lambda: any(
                tail in compact(screen(pane, source))
                for source in ("visible", "recent-unwrapped")
            ),
            5,
            "final answer not visible in the rendered TUI",
        )
    cursors = {
        cursor
        for entry in [*earlier, *actual]
        for cursor in (entry.get("cursor"), (entry.get("body") or {}).get("scroll_id"))
        if cursor
    }
    require(
        all(
            cursor not in answer and cursor not in json.dumps(results)
            for cursor in cursors
        ),
        "answer exposed a continuation value",
    )
    check_cards(pane, results, cursors)
    verified_facts = answer_fact_count(turn, answer)
    require(
        verified_facts == len(turn.facts),
        f"answer matched {verified_facts} of {len(turn.facts)} independently verified facts",
    )
    if isinstance(turn, AuditAttributionTurn):
        require(
            all(
                audit_actor_verified(expected, answer, results)
                for expected in turn.audit_actors
            ),
            "answer omitted the account label bound to an independently verified audit event",
        )
    return {
        "result": "passed",
        "checks": {
            "journal": True,
            "independentApi": True,
            "settledTui": True,
            "cardDisclosure": bool(results),
            **audit_checks,
        },
        "requests": len(actual),
        "blockedBeforeDispatch": len(wire) - len(actual),
    }


def qualify_fixture_gateway(args, root, environment):
    """Qualify the isolated profile that will actually select the model."""
    try:
        result = subprocess.run(  # noqa: S603 - verified artifact and scoped LiteLLM arguments
            [
                args.executable,
                "models",
                "audit",
                "--provider",
                "litellm",
                "--model",
                args.model.split("/", 1)[1],
                "--json",
            ],
            cwd=root,
            env=environment,
            capture_output=True,
            check=False,
            timeout=150,
        )
    except subprocess.TimeoutExpired:
        message = "isolated LiteLLM qualification timed out"
        raise UnavailableError(message) from None
    require_live(
        result.returncode == 0,
        "installed executable could not qualify the isolated LiteLLM route",
    )


def selected_model(journal, selector):
    """Check the latest recorded model in the exact bound session."""
    active = next(
        (
            entry.get("model")
            for entry in reversed(read_entries(journal))
            if entry.get("type") == "model_change"
        ),
        None,
    )
    return active == selector


def model_prompt_ready(pane, selector, *, journal_fallback=False):
    """Wait for an active editor when Herdr cannot classify the startup pane."""
    state = json.loads(herdr("pane", "get", pane))["result"]["pane"].get("agent_status")
    if state in ("idle", "done"):
        return True
    if not journal_fallback or state not in (None, "unknown"):
        return False
    model = selector.split("/", 1)[1]
    return any(
        compact(model) in compact(line)
        for line in screen(pane).splitlines()
        if "--model" not in line
    )


def submit_turn(pane, journal, wire, prompt, *, journal_fallback=False):
    """Wait for the submitted prompt to settle and collect only its new exchanges."""
    journal_start, wire_start = len(read_entries(journal)), len(read_entries(wire))
    herdr("pane", "run", pane, prompt)
    entries = wait(
        lambda: settled_entries(
            pane, journal, journal_start, prompt, journal_fallback=journal_fallback
        ),
        150,
        "fresh Herdr turn did not settle",
    )
    return entries, read_entries(wire)[wire_start:]


def require_reply_model(entries, selector):
    """Reject a terminal reply from another provider or model."""
    reply = next(
        entry["message"]
        for entry in reversed(entries)
        if entry.get("type") == "message"
    )
    require(
        f"{reply.get('provider')}/{reply.get('model')}" == selector,
        "terminal reply used a different model than the bound session",
    )


@contextlib.contextmanager
def case_pane(args, lab, root, *, profile_environment=None, journal_fallback=False):
    """Start one bound XC journal and close only the pane created for it."""
    root = root.resolve(strict=True)
    os.umask(0o077)
    policy = {
        "origin": lab.origin,
        "profileId": lab.profile_id,
        "namespace": lab.ns,
        "credential": hashlib.sha256(lab.auth.encode()).hexdigest(),
    }
    if getattr(lab, "healthcheck", None):
        policy["healthcheck"] = lab.healthcheck
    if fixtures := getattr(lab, "fixtures", None):
        policy["fixtures"] = fixtures
    write_json(root / "policy.json", policy)
    environment = dict(profile_environment or {})
    environment.setdefault("PI_CODING_AGENT_DIR", str(root / "agent"))
    environment.setdefault("PI_CONFIG_DIR", os.path.relpath(root / "xcsh", Path.home()))
    environment.setdefault("TMPDIR", str(root))
    environment.setdefault("PATH", os.environ["PATH"])
    environment.update(
        XCSH_LIVE_QA_POLICY=str(root / "policy.json"),
        XCSH_PROTOTYPE_BUILD_ID=args.build,
    )
    agent_dir = Path(environment["PI_CODING_AGENT_DIR"])
    require(
        agent_dir.resolve().is_relative_to(root),
        "acceptance profile escaped the task directory",
    )
    agent_dir.mkdir(mode=0o700, exist_ok=True)
    configure_litellm(
        agent_dir,
        environment,
        args.model.split("/", 1)[1],
        qualify_with=args.executable,
    )
    if policy.get("healthcheck"):
        qualify_fixture_gateway(args, root, environment)
    # The launch script contains paths only. Herdr reads credentials through a private FIFO.
    fifo = root / "gateway-env"
    os.mkfifo(fifo, 0o600)

    def supply_environment():
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            try:
                fd = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
            except OSError:
                time.sleep(0.1)
                continue
            with contextlib.suppress(BrokenPipeError), os.fdopen(fd, "w") as stream:
                json.dump(environment, stream)
            return

    startup = [
        str(args.executable),
        "--context",
        args.context,
        "--model",
        args.model,
        f"--cd={root}",
        "--thinking=low",
        "--session-dir",
        str(root / "sessions"),
        "--tools",
        getattr(lab, "tools", "xcsh_api" if fixtures else "xcsh_api,read"),
        "--no-extensions",
        "--no-lsp",
        "--no-mcp",
        "--no-skills",
        "--no-rules",
        "--no-memories",
        "--no-title",
    ]
    script = root / "launch.py"
    script.write_text(
        "import json, os, sys\n"
        "with open(sys.argv[1]) as pipe:\n"
        "    launch_environment = json.load(pipe)\n"
        "os.execve(sys.argv[2], sys.argv[2:], launch_environment)\n"
    )
    (root / ".zshrc").write_text("print -r -- 'xcsh QA shell ready'\n")
    workspace = json.loads(herdr("pane", "current", "--current"))["result"]["pane"][
        "workspace_id"
    ]
    pane = json.loads(
        herdr(
            "tab",
            "create",
            "--workspace",
            workspace,
            "--cwd",
            str(root),
            "--label",
            "XC acceptance",
            "--env",
            f"ZDOTDIR={root}",
            "--no-focus",
        )
    )["result"]["root_pane"]["pane_id"]
    try:
        wait(
            lambda: "xcsh QA shell ready" in screen(pane),
            15,
            "Herdr shell did not become ready",
        )
        worker = threading.Thread(target=supply_environment, daemon=True)
        worker.start()
        herdr(
            "pane",
            "run",
            pane,
            shlex.join([sys.executable, str(script), str(fifo), *startup]),
        )
        wait(
            (root / "ready").is_file,
            75,
            "installed XC API dispatch guard did not load",
        )
        wait(
            lambda: model_prompt_ready(
                pane, args.model, journal_fallback=journal_fallback
            ),
            30,
            "xcsh did not show the requested model before namespace selection",
        )
        model_label = compact(args.model.split("/", 1)[1])
        wait(
            lambda: model_label in compact(screen(pane)),
            45,
            "the Herdr editor did not show the selected model",
        )
        herdr("pane", "run", pane, f"/namespace {lab.ns}")
        wait(lambda: lab.ns in screen(pane), 20, "selected namespace is not visible")
        journal = wait(
            lambda: bound_journal(root, lab),
            20,
            "journal binding or namespace selection could not be verified",
        )
        require(
            selected_model(journal, args.model),
            "requested LiteLLM model is not active in the fresh bound journal",
        )
        require(
            not any(entry.get("type") == "message" for entry in read_entries(journal)),
            "conversation did not start in a fresh journal",
        )
        yield pane, journal
    finally:
        herdr("pane", "close", pane)


def run_case(args, lab, turns, prompts, root):
    """Submit and verify one turn at a time in the same fresh journal."""
    rows = []
    with case_pane(args, lab, root) as (pane, journal):
        earlier: list[Json] = []
        for number, (turn, prompt) in enumerate(zip(turns, prompts, strict=True), 1):
            if turn.blocked:
                rows.append(
                    {"turn": number, "result": "blocked", "reason": turn.blocked}
                )
                continue
            try:
                entries, observed = submit_turn(pane, journal, root / "wire", prompt)
            except AcceptanceError as error:
                rows.append({"turn": number, "result": "failed", "reason": str(error)})
                break
            try:
                require_reply_model(entries, args.model)
                result = turn_result(pane, prompt, turn, entries, observed, earlier)
                rows.append({"turn": number, **result})
            except AcceptanceError as error:
                rows.append({"turn": number, "result": "failed", "reason": str(error)})
            finally:
                herdr("pane", "send-keys", pane, "esc")
    rows.extend(
        {"turn": number, "result": "blocked", "reason": "earlier turn did not settle"}
        for number in range(len(rows) + 1, len(turns) + 1)
    )
    return rows


def parse_arguments(argv, *, cases=None):
    """Validate the managed host, exact artifact and designated scope arguments."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--context", default="f5-amer-ent")
    parser.add_argument("--tenant", default="f5-amer-ent")
    parser.add_argument("--namespace", default="r-mordasiewicz")
    parser.add_argument("--model", default="litellm/gpt-6.2-sol")
    parser.add_argument("--start")
    parser.add_argument("--end")
    parser.add_argument(
        "--case",
        choices=LIVE_CONVERSATIONS if cases is None else cases,
        action="append",
    )
    parser.add_argument(
        "--preflight",
        action="store_true",
        help="Verify independent data prerequisites without submitting any model turns",
    )
    parser.add_argument("--receipt", type=Path, required=True)
    args = parser.parse_args(argv)
    if (
        platform.system() != "Darwin"
        or os.environ.get("HERDR_ENV") != "1"
        or not args.model.startswith("litellm/")
    ):
        parser.error("run this LiteLLM gate in a managed MacBook Herdr pane")
    if not all(
        NAME.fullmatch(value) for value in (args.context, args.tenant, args.namespace)
    ):
        parser.error("context, tenant and namespace must be concrete names")
    if bool(args.start) != bool(args.end):
        parser.error("supply both UTC bounds")
    if args.start:
        try:
            start, end = (
                datetime.fromisoformat(value) for value in (args.start, args.end)
            )
            require(
                start < end
                and (end - start).total_seconds() >= 2
                and (utc(start), utc(end)) == (args.start, args.end),
                "invalid UTC interval",
            )
        except (ValueError, TypeError, AcceptanceError):
            parser.error(
                "UTC bounds must be ordered whole-second timestamps ending in Z"
            )
    command("herdr", "pane", "current", "--current")
    args.executable = args.executable.absolute()
    args.executable.resolve(strict=True)
    return args


def prepare_case(lab: Lab | None, name: str, blocker: str | None):
    """Bind the verified scope or retain the exact preflight blocker."""
    if lab is None:
        raise AcceptanceError(blocker or "preflight did not complete")
    bindings, turns = lab.case(name)
    return lab.bindings | bindings, turns


def main(argv):
    """Run ordered conversations and emit only sanitized acceptance evidence."""
    args = parse_arguments(argv)
    receipt = {
        "owner": "PR #6162 XC API live acceptance",
        "purpose": "Record per-turn scope, journal, independent API and Herdr checks",
        "releaseCondition": "Remove after the acceptance evidence is reviewed and published",
        "model": args.model,
        "scope": {"tenant": args.tenant, "namespace": args.namespace},
        "sourceCommit": args.commit,
        "preflightOnly": args.preflight,
        "conversations": [],
    }
    chosen = [name for name in LIVE_CONVERSATIONS if not args.case or name in args.case]
    lab = None
    stage = "candidate verification"
    try:
        if not args.preflight:
            identity = json.loads(command(args.executable, "--prototype-identity"))
            require(
                identity.get("base_commit") == args.commit
                and identity.get("dirty") is False,
                "installed prototype does not match the requested clean PR revision",
            )
            args.build = receipt["build"] = identity["build_id"]
        stage = "independent identity and namespace preflight"
        lab = Lab(args)
        receipt["verifiedIdentityAndNamespace"] = True
    except (AcceptanceError, OSError, KeyError, ValueError) as error:
        receipt["blocker"] = str(error) if isinstance(error, AcceptanceError) else stage
    with tempfile.TemporaryDirectory(prefix="xcsh-live-qa-") as temporary:
        root = Path(temporary).resolve()
        for name in chosen:
            templates = LIVE_CONVERSATIONS[name]
            directory = root / name
            directory.mkdir(mode=0o700)
            try:
                bindings, turns = prepare_case(lab, name, receipt.get("blocker"))
                prompts = [template.format_map(bindings) for template in templates]
                if args.preflight:
                    rows = [
                        {
                            "turn": number,
                            "result": "blocked",
                            "reason": turn.blocked
                            or "independent prerequisite verified; live replay not run",
                        }
                        for number, turn in enumerate(turns, 1)
                    ]
                else:
                    rows = run_case(args, lab, turns, prompts, directory)
            except (
                AcceptanceError,
                OSError,
                subprocess.TimeoutExpired,
                ValueError,
                KeyError,
                TypeError,
            ) as error:
                reason = (
                    str(error)
                    if isinstance(error, AcceptanceError)
                    else "preflight or runner could not verify evidence"
                )
                rows = [
                    {"turn": number, "result": "blocked", "reason": reason}
                    for number in range(1, len(templates) + 1)
                ]
            outcome = (
                "failed"
                if any(row["result"] == "failed" for row in rows)
                else "blocked"
                if any(row["result"] == "blocked" for row in rows)
                else "passed"
            )
            case = {"case": name, "result": outcome, "turns": rows}
            receipt["conversations"].append(case)
            print(json.dumps(case), flush=True)
    receipt["privateCapturesRemoved"] = not root.exists()
    write_json(args.receipt, receipt)
    return int(any(case["result"] != "passed" for case in receipt["conversations"]))
