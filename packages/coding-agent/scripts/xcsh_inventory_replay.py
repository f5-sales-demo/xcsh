"""Score the HTTP load balancer replay in a task-owned Herdr pane on the managed MacBook."""

import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

CONSOLE = "https://f5-sales-demo.console.ves.volterra.io"
NAMESPACE = "webapp-api-protection"
CORPUS = (
    Path(__file__).resolve().parent.parent
    / "test/fixtures/http-load-balancer-inventory-conversations.json"
)
ROUTE = re.compile(
    r"/api/config/namespaces/([a-z][a-z0-9-]*)/http_loadbalancers(?:[/?].*)?$"
)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: object) -> None:
        """Decline redirects before credentials can leave the selected origin."""
        return


def _run(*args: str) -> str:
    return subprocess.check_output(args, text=True, timeout=15)  # noqa: S603


def _live_reference(binary: str) -> dict[str, list[dict[str, Any]]]:
    (profile,) = json.loads(
        _run(binary, "context", "export", "f5-sales-demo", "--include-token")
    )["contexts"]
    if profile["apiUrl"].rstrip("/") != CONSOLE or not profile.get("apiToken"):
        message = "An authenticated f5-sales-demo operating profile is required."
        raise ValueError(message)

    def get(path: str) -> dict[str, Any]:
        request = urllib.request.Request(  # noqa: S310
            CONSOLE + path,
            headers={"Authorization": "APIToken " + profile["apiToken"]},
        )
        with urllib.request.build_opener(_NoRedirect()).open(
            request, timeout=10
        ) as response:
            return json.load(response)

    result: dict[str, list[dict[str, Any]]] = {}
    for namespace in (NAMESPACE, "shared"):
        identity = get(f"/api/web/namespaces/{namespace}")["system_metadata"]["tenant"]
        body = get(
            f"/api/config/namespaces/{namespace}/http_loadbalancers?report_fields=get_spec"
        )
        rows = body["items"] or []
        if body.get("errors") or any(
            row["namespace"] != namespace or row["tenant"] != identity for row in rows
        ):
            message = "The independent reference read did not verify complete scope."
            raise ValueError(message)
        result[namespace] = sorted(rows, key=lambda row: row["name"])
    return result


def _normalized_domain(value: str) -> str:
    return value.lower().removesuffix(".")


def _matching(
    card: dict[str, Any], source: dict[str, list[dict[str, Any]]]
) -> list[str]:
    query = card["query"]
    filters = query["filters"]
    result = []
    for row in source[query["namespace"]]:
        spec = row["get_spec"] or {}
        if filters.get("name", "").lower() not in row["name"]:
            continue
        if "discovery" in filters:
            enabled = isinstance(spec.get("enable_api_discovery"), dict)
            disabled = isinstance(spec.get("disable_api_discovery"), dict)
            if enabled == disabled or enabled != filters["discovery"]:
                continue
        if "dns" in filters and _normalized_domain(filters["dns"]) not in {
            _normalized_domain(domain) for domain in spec["domains"] or []
        }:
            continue
        result.append(row["name"])
    return result


def _session_root() -> Path:
    agent = Path.home() / os.environ.get("PI_CONFIG_DIR", ".xcsh") / "agent"
    override = os.environ.get("PI_CODING_AGENT_DIR")
    if override and Path(override).resolve() != agent.resolve():
        return Path(override).resolve() / "sessions" / ".tenant-workspaces"
    data = (
        Path(os.environ["XDG_DATA_HOME"]) / "xcsh"
        if os.environ.get("XDG_DATA_HOME")
        else None
    )
    if data and data.is_dir():
        agent = data
    return agent / "sessions" / ".tenant-workspaces"


def _selection_record(project: Path) -> Path:
    digest = hashlib.sha256(str(project.resolve()).encode()).hexdigest()
    return _session_root() / f"project-{digest}.json"


def _tenant_workspace(project: Path, record: Path) -> Path:
    (selection,) = json.loads(record.read_text())
    if selection["scope"] != {"kind": "operating"} or selection["origin"] != CONSOLE:
        message = "The replay did not activate the authorized operating tenant."
        raise ValueError(message)
    binding = [str(project.resolve()), selection["target"]["name"], CONSOLE, None]
    digest = hashlib.sha256(
        json.dumps(binding, separators=(",", ":")).encode()
    ).hexdigest()
    return record.parent / digest


def _release_workspace(project: Path, record: Path, workspace: Path) -> None:
    if (
        workspace.is_symlink()
        or record.is_symlink()
        or any(
            Path(json.loads(path.read_text().splitlines()[0])["cwd"]).resolve()
            != project.resolve()
            for path in (workspace / "sessions").glob("*.jsonl")
        )
    ):
        message = "The journal backing the replay has an unexpected project binding."
        raise ValueError(message)
    if workspace.exists():
        shutil.rmtree(workspace)
    record.unlink(missing_ok=True)


def _journal(folder: Path) -> list[dict[str, Any]]:
    paths = list(folder.glob("*.jsonl"))
    if not paths:
        return []
    records = []
    for line in (
        max(paths, key=lambda path: path.stat().st_mtime_ns).read_text().splitlines()
    ):
        try:
            records.append(json.loads(line))
        except ValueError:
            continue
    return records


_CARD_ACTIONS = {"list", "compound", "slash"}
_ANALYSIS_ACTIONS = {"compound", "analysis", "detail", "other"}


def _query_matches(query: dict, key: str, expected: Any) -> bool:
    if key == "requireColumns":
        return set(expected) <= set(query["columns"])
    if key == "excludeColumns":
        return not set(expected) & set(query["columns"])
    if key == "filters" and "dns" in expected:
        actual = query["filters"].copy()
        actual["dns"] = _normalized_domain(actual.get("dns", ""))
        return actual == {**expected, "dns": _normalized_domain(expected["dns"])}
    return query.get(key) == expected


def _score_card(card: dict, source: dict, expected_query: dict) -> list[str]:
    query = card["query"]
    failures = [
        "query-" + key
        for key, value in expected_query.items()
        if not _query_matches(query, key, value)
    ]
    try:
        names = _matching(card, source)
        start = (query["page"] - 1) * query["pageSize"]
        page = names[start : start + query["pageSize"]]
        name_index = query["columns"].index("metadata.name")
        if (
            card["incomplete"]
            or card["matched"] != len(names)
            or [row[name_index] for row in card["rows"]] != page
        ):
            failures.append("reference")
    except (KeyError, ValueError, IndexError, TypeError):
        failures.append("reference")
    return failures


def _receipt_scope(receipt: dict, namespaces: set[str]) -> bool:
    route = ROUTE.fullmatch(receipt["path"])
    return receipt["method"] == "GET" and bool(route and route.group(1) in namespaces)


def _score_reads(
    receipts: list[dict], expected: str, namespaces: set[str], query: dict
) -> list[str]:
    required = {
        "list": {"inventory"},
        "slash": {"inventory"},
        "compound": {"inventory", "analysis"},
        "detail": {"analysis"},
        "analysis": {"analysis"},
    }.get(expected, set())
    failures = []
    if {receipt["kind"] for receipt in receipts} != required:
        failures.append("read-kind")
    if any(not _receipt_scope(receipt, namespaces) for receipt in receipts):
        failures.append("read-scope")
    if len({receipt["requestId"] for receipt in receipts}) != len(receipts):
        failures.append("request-identity")
    if expected == "detail" and any(
        not receipt["path"].endswith("/http_loadbalancers/" + query["object"])
        for receipt in receipts
    ):
        failures.append("named-read")
    return failures


def _score_turn(
    entries: list[dict], expected: str, classifier: str, source: dict, query: dict
) -> list[str]:
    routes = [
        entry["data"]
        for entry in entries
        if entry.get("customType") == "xcsh_inventory_route"
    ]
    receipts = [
        receipt
        for entry in entries
        if entry.get("customType") == "xcsh_inventory_reads"
        for receipt in entry["data"]["receipts"]
    ]
    cards = [
        entry["details"]
        for entry in entries
        if entry.get("customType") == "xcsh-inventory"
        and entry.get("details", {}).get("version") == 1
    ]
    failures = _score_reads(receipts, expected, set(source), query)
    if expected in {"list", "analysis", "compound", "detail", "clarify"}:
        if (
            len(routes) != 1
            or routes[0]["classifier"] != classifier
            or routes[0]["action"] != expected
        ):
            outcome = routes[0].get("classifierOutcome") if len(routes) == 1 else None
            reason = (
                "unavailable"
                if outcome == "unavailable"
                else "wrong-route"
                if routes
                else "missing"
            )
            failures.append("classifier-" + reason)
    elif expected in {"slash", "picker"} and routes:
        failures.append("slash-classifier")
    if expected in _CARD_ACTIONS:
        failures.extend(
            _score_card(cards[0], source, query) if len(cards) == 1 else ["card"]
        )
    elif cards:
        failures.append("unexpected-card")
    roles = [entry["message"] for entry in entries if entry.get("type") == "message"]
    if expected != "other" and any(
        role.get("role") == "toolResult"
        or any(
            isinstance(block, dict) and block.get("type") == "toolCall"
            for block in role.get("content", [])
        )
        for role in roles
    ):
        failures.append("provider-tool")
    if expected in _ANALYSIS_ACTIONS and not any(
        role.get("role") == "assistant"
        and role.get("stopReason") == "stop"
        and role.get("content")
        for role in roles
    ):
        failures.append("analysis-answer")
    return failures


def _wait_for(predicate: Callable[[], object], timeout: float = 30) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.25)
    raise TimeoutError


@dataclass(frozen=True)
class _Pane:
    id: str

    def screen(self) -> str:
        """Read the currently visible terminal without publishing its contents."""
        return _run("herdr", "pane", "read", self.id, "--source", "visible")

    def submit(self, prompt: str) -> None:
        """Submit text and Enter atomically to the owned pane."""
        _run("herdr", "pane", "run", self.id, prompt)

    def key(self, key: str) -> None:
        """Send one logical key to the owned pane."""
        _run("herdr", "pane", "send-keys", self.id, key)

    def shell_active(self) -> bool:
        """Require the pane's own shell before launching or releasing a session."""
        info = json.loads(_run("herdr", "pane", "process-info", "--pane", self.id))[
            "result"
        ]["process_info"]
        return bool(info["foreground_processes"]) and all(
            process["pid"] == info["shell_pid"]
            for process in info["foreground_processes"]
        )

    def exit(self) -> None:
        """Settle the current replay session through its normal exit command."""
        if not self.shell_active():
            self.key("esc")
            self.submit("/exit")
            _wait_for(
                lambda: self.shell_active() or "Review exit session" in self.screen(),
                15,
            )
            if not self.shell_active():
                self.key("down")
                self.key("enter")
                _wait_for(self.shell_active, 20)


def _settled(entries: list[dict], expected: str) -> bool:
    for entry in entries:
        message = entry.get("message", {})
        if (
            entry.get("type") == "message"
            and message.get("role") == "assistant"
            and message.get("stopReason") != "toolUse"
        ):
            return True
        if entry.get("customType") == "xcsh-inventory" and (
            expected not in _ANALYSIS_ACTIONS or entry.get("content")
        ):
            return True
    return False


def _run_turn(
    pane: _Pane, turn: dict, sessions: Path, classifier: str, source: dict
) -> list[str]:
    expected = turn["expect"]
    start = len(_journal(sessions))
    pane.submit(turn["prompt"])
    if expected == "picker":
        _wait_for(lambda: "HTTP Load Balancer Columns" in pane.screen())
        pane.key("esc")
        return _score_turn(_journal(sessions)[start:], expected, classifier, source, {})
    seen_card = False

    def completed() -> bool:
        nonlocal seen_card
        entries = _journal(sessions)[start:]
        if (
            expected == "compound"
            and not seen_card
            and any(entry.get("customType") == "xcsh-inventory" for entry in entries)
        ):
            seen_card = "Columns" in pane.screen()
        return _settled(entries, expected)

    _wait_for(completed, 75)
    failures = _score_turn(
        _journal(sessions)[start:], expected, classifier, source, turn.get("query", {})
    )
    if not failures and expected in _CARD_ACTIONS and not seen_card:
        _wait_for(lambda: "Columns" in pane.screen())
    return failures


def _commands(case: dict, bindings: dict[str, str]) -> list[dict]:
    encoded = json.dumps(case["turns"])
    for token, value in bindings.items():
        encoded = encoded.replace(token, json.dumps(value)[1:-1])
    return json.loads(encoded)


def _run_case(
    pane: _Pane,
    case: dict,
    project: Path,
    command: list[str],
    classifier: str,
    source: dict,
) -> list[dict]:
    selection = _selection_record(project)
    if selection.exists() or not pane.shell_active():
        message = (
            "The replay needs a fresh project and an idle shell in the owned pane."
        )
        raise ValueError(message)
    pane.submit(
        shlex.join(
            [*command, "--session-dir", str(project / "sessions"), "--cd", str(project)]
        )
    )
    outcomes = []
    try:
        _wait_for(lambda: selection.is_file() and "f5-sales-demo" in pane.screen())
        sessions = _tenant_workspace(project, selection) / "sessions"
        pane.submit("/namespace " + NAMESPACE)
        _wait_for(lambda: f"f5-sales-demo:{NAMESPACE}" in pane.screen())
        for index, turn in enumerate(case["turns"], 1):
            failures = _run_turn(pane, turn, sessions, classifier, source)
            outcomes.append(
                {
                    "case": case["id"],
                    "turn": index,
                    "expected": turn["expect"],
                    "failures": failures,
                }
            )
    except TimeoutError:
        outcomes.append(
            {
                "case": case["id"],
                "turn": len(outcomes) + 1,
                "failures": ["settlement-or-render-timeout"],
            }
        )
    finally:
        pane.exit()
        if selection.is_file():
            _release_workspace(
                project, selection, _tenant_workspace(project, selection)
            )
    return outcomes


def _replay(
    binary: str, pane: str, family: str, classifier: str, chosen: set[str], parent: Path
) -> list[dict]:
    source = _live_reference(binary)
    row = next(
        row
        for row in source[NAMESPACE]
        if isinstance(row["get_spec"].get("disable_api_discovery"), dict)
    )
    bindings = {"{{name}}": row["name"], "{{dns}}": row["get_spec"]["domains"][0]}
    command = [
        binary,
        "--context",
        "f5-sales-demo",
        "--model-family",
        family,
        "--no-memories",
        "--no-extensions",
        "--no-skills",
        "--no-rules",
        "--no-title",
    ]
    outcomes = []
    for case in json.loads(CORPUS.read_text()):
        if chosen and case["id"] not in chosen:
            continue
        case["turns"] = _commands(case, bindings)
        with tempfile.TemporaryDirectory(prefix="session-", dir=parent) as temp:
            outcomes.extend(
                _run_case(_Pane(pane), case, Path(temp), command, classifier, source)
            )
    return outcomes


def _main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--pane", required=True)
    parser.add_argument(
        "--family", choices=["litellm/anthropic", "litellm/openai"], required=True
    )
    parser.add_argument(
        "--classifier",
        required=True,
        help="Exact provider/model selector from the qualified family",
    )
    parser.add_argument("--scratch", type=Path, required=True)
    parser.add_argument("--case", action="append", default=[])
    args = parser.parse_args()
    if os.environ.get("HERDR_ENV") != "1" or not args.binary.is_absolute():
        parser.error(
            "Run from a managed Herdr pane with an absolute verified xcsh launcher."
        )
    if any(str(case).startswith("/") for case in args.case):
        parser.error("Provide corpus case IDs.")
    args.scratch.mkdir(parents=True, exist_ok=True, mode=0o700)
    layout = json.loads(_run("herdr", "pane", "layout", "--pane", args.pane))["result"][
        "layout"
    ]
    width = next(
        pane["rect"]["width"]
        for pane in layout["panes"]
        if pane["pane_id"] == args.pane
    )
    results = _replay(
        str(args.binary),
        args.pane,
        args.family,
        args.classifier,
        set(args.case),
        args.scratch,
    )
    sys.stdout.write(
        json.dumps(
            {
                "family": args.family,
                "classifier": args.classifier,
                "width": width,
                "turns": results,
            },
            indent=2,
        )
        + "\n"
    )
    expected_turns = sum(
        len(case["turns"])
        for case in json.loads(CORPUS.read_text())
        if not args.case or case["id"] in args.case
    )
    if (
        not results
        or len(results) != expected_turns
        or any(turn["failures"] for turn in results)
    ):
        raise SystemExit(1)


if __name__ == "__main__":
    _main()
