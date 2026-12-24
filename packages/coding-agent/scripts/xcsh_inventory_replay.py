"""Score the HTTP load balancer replay in a task-owned Herdr pane on the managed MacBook."""

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections.abc import Callable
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


def _score_turn(
    entries: list[dict[str, Any]],
    expected: str,
    classifier: str,
    source: dict,
    expected_query: dict[str, Any],
) -> list[str]:
    failures = []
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
    roles = [
        entry.get("message", {}) for entry in entries if entry.get("type") == "message"
    ]
    if expected in {"list", "analysis", "compound", "detail", "clarify"}:
        if (
            len(routes) != 1
            or routes[0]["classifier"] != classifier
            or routes[0]["action"] != expected
        ):
            failures.append("classifier")
    elif expected in {"slash", "picker"} and routes:
        failures.append("slash-classifier")
    if expected in {"list", "compound", "slash"}:
        if len(cards) != 1:
            failures.append("card")
        else:
            (card,) = cards
            try:
                names = _matching(card, source)
                query = card["query"]
                for key, expected_value in expected_query.items():
                    if key == "requireColumns":
                        matched = set(expected_value) <= set(query["columns"])
                    elif key == "excludeColumns":
                        matched = not set(expected_value) & set(query["columns"])
                    elif key == "filters" and "dns" in expected_value:
                        actual_value = query["filters"].copy()
                        actual_value["dns"] = _normalized_domain(
                            actual_value.get("dns", "")
                        )
                        matched = actual_value == {
                            **expected_value,
                            "dns": _normalized_domain(expected_value["dns"]),
                        }
                    else:
                        matched = query.get(key) == expected_value
                    if not matched:
                        failures.append("query-" + key)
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
    elif cards:
        failures.append("unexpected-card")
    required = {
        "list": {"inventory"},
        "slash": {"inventory"},
        "compound": {"inventory", "analysis"},
        "detail": {"analysis"},
        "analysis": {"analysis"},
    }.get(expected, set())
    if {receipt["kind"] for receipt in receipts} != required:
        failures.append("read-kind")
    for receipt in receipts:
        route = ROUTE.fullmatch(receipt["path"])
        if receipt["method"] != "GET" or not route or route.group(1) not in source:
            failures.append("read-scope")
    if len({receipt["requestId"] for receipt in receipts}) != len(receipts):
        failures.append("request-identity")
    if expected == "detail" and any(
        not receipt["path"].endswith("/http_loadbalancers/" + expected_query["object"])
        for receipt in receipts
    ):
        failures.append("named-read")
    if expected != "other" and any(
        role.get("role") == "toolResult"
        or any(
            isinstance(block, dict) and block.get("type") == "toolCall"
            for block in role.get("content", [])
        )
        for role in roles
    ):
        failures.append("provider-tool")
    return failures


def _wait_for(predicate: Callable[[], object], timeout: float = 30) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.25)
    raise TimeoutError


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
    outcomes = []

    def screen() -> str:
        return _run("herdr", "pane", "read", pane, "--source", "visible")

    def submit(prompt: str) -> None:
        _run("herdr", "pane", "run", pane, prompt)

    def shell_active() -> bool:
        info = json.loads(_run("herdr", "pane", "process-info", "--pane", pane))[
            "result"
        ]["process_info"]
        return bool(info["foreground_processes"]) and all(
            process["pid"] == info["shell_pid"]
            for process in info["foreground_processes"]
        )

    if not shell_active():
        message = "The replay pane must be at its shell prompt."
        raise ValueError(message)

    for case in json.loads(CORPUS.read_text()):
        if chosen and case["id"] not in chosen:
            continue
        with tempfile.TemporaryDirectory(prefix="session-", dir=parent) as temp:
            root = Path(temp)
            (root / "sessions").mkdir()
            command = shlex.join(
                [
                    binary,
                    "--context",
                    "f5-sales-demo",
                    "--model-family",
                    family,
                    "--session-dir",
                    str(root / "sessions"),
                    "--no-memories",
                    "--no-extensions",
                    "--no-skills",
                    "--no-rules",
                    "--no-title",
                    "--cd",
                    temp,
                ]
            )
            submit(command)
            try:
                _wait_for(lambda: "f5-sales-demo" in screen())
                submit("/namespace " + NAMESPACE)
                _wait_for(lambda: NAMESPACE in screen())
                for index, template in enumerate(case["turns"], 1):
                    turn_json = json.dumps(template)
                    for token, value in bindings.items():
                        turn_json = turn_json.replace(token, json.dumps(value)[1:-1])
                    turn = json.loads(turn_json)
                    prompt = turn["prompt"]
                    start = len(_journal(root / "sessions"))
                    expected = turn["expect"]
                    submit(prompt)
                    failures = []
                    try:
                        if expected == "picker":
                            _wait_for(lambda: "HTTP Load Balancer Columns" in screen())
                            _run("herdr", "pane", "send-keys", pane, "esc")
                        else:

                            def settled(
                                directory: Path = root / "sessions",
                                offset: int = start,
                                outcome: str = expected,
                            ) -> list[dict[str, Any]] | None:
                                delta = _journal(directory)[offset:]
                                if outcome in {
                                    "compound",
                                    "analysis",
                                    "detail",
                                    "other",
                                }:
                                    return (
                                        delta
                                        if any(
                                            entry.get("message", {}).get("role")
                                            == "assistant"
                                            for entry in delta
                                        )
                                        else None
                                    )
                                return (
                                    delta
                                    if any(
                                        entry.get("customType") == "xcsh-inventory"
                                        for entry in delta
                                    )
                                    else None
                                )

                            _wait_for(settled, 50)
                            delta = _journal(root / "sessions")[start:]
                            failures.extend(
                                _score_turn(
                                    delta,
                                    expected,
                                    classifier,
                                    source,
                                    turn.get("query", {}),
                                )
                            )
                            if expected in {"list", "compound", "slash"}:
                                _wait_for(lambda: "Columns" in screen())
                    except TimeoutError:
                        failures.append("settlement-or-render-timeout")
                    outcomes.append(
                        {
                            "case": case["id"],
                            "turn": index,
                            "expected": expected,
                            "failures": failures,
                        }
                    )
                    if "settlement-or-render-timeout" in failures:
                        break
            except TimeoutError:
                outcomes.append(
                    {"case": case["id"], "turn": 0, "failures": ["context-or-startup"]}
                )
            finally:
                if not shell_active():
                    _run("herdr", "pane", "send-keys", pane, "esc")
                    submit("/quit")
                    try:
                        _wait_for(shell_active, 8)
                    except TimeoutError:
                        outcomes.append(
                            {
                                "case": case["id"],
                                "turn": 0,
                                "failures": ["pane-did-not-exit"],
                            }
                        )
            if not shell_active():
                break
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
