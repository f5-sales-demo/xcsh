"""Resolve the IAM conversation corpus and independently check report journals."""

import argparse
import concurrent.futures
import datetime as dt
import json
import re
import subprocess
import sys
import urllib.request
import uuid
from http import HTTPStatus
from pathlib import Path
from typing import Any, cast

Record = dict[str, Any]
Inventory = dict[str, list[Record]]

_MIN_WORD = 4
_AMBIGUITY = 2
_MASK = re.compile(r"#[A-Z0-9]{4}#")
COLLECTIONS = {
    "users": ("custom/namespaces/system/user_roles", "items", "users"),
    "groups": ("custom/namespaces/system/user_groups", "user_groups", "groups"),
    "roles": ("custom/namespaces/system/roles", "items", "roles"),
    "tenantAccess": (
        "namespaces/system/allowed_tenants?report_fields=tenant_id,allowed_groups,status",
        "items",
        "tenant_access",
    ),
    "apiGroups": (
        "namespaces/system/api_groups?report_fields=elements",
        "items",
        "api_groups",
    ),
    "serviceCredentials": (
        "namespaces/system/service_credentials",
        "items",
        "service_credentials",
    ),
}
CORPUS = (
    Path(__file__).resolve().parent.parent / "test/fixtures/xcsh-iam-conversations.json"
)
CONSOLE = "https://f5-sales-demo.console.ves.volterra.io"


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: object) -> None:
        """Reject redirects rather than forwarding the tenant authorization."""
        return


def _inventory(binary: str) -> tuple[str, Inventory]:
    # The operator supplies the already verified executable as an absolute path.
    raw = subprocess.check_output(  # noqa: S603
        [binary, "context", "export", "f5-sales-demo", "--include-token", "--json"],
        stderr=subprocess.DEVNULL,
    )
    (context,) = json.loads(raw)["contexts"]
    if context["apiUrl"].rstrip("/") != CONSOLE or not context.get("apiToken"):
        message = "The saved direct f5-sales-demo context must be connected."
        raise ValueError(message)

    def get(entry: tuple[str, tuple[str, str, str]]) -> tuple[str, list[Record]]:
        collection, (path, key, _) = entry
        # Origin and paths are fixed HTTPS GET projections.
        request = urllib.request.Request(  # noqa: S310
            f"{CONSOLE}/api/web/{path}",
            headers={
                "Authorization": f"APIToken {context['apiToken']}",
                "Accept": "application/json",
                "X-Request-ID": str(uuid.uuid4()),
            },
        )
        try:
            with urllib.request.build_opener(_NoRedirect).open(
                request, timeout=30
            ) as response:
                return collection, sorted(
                    json.load(response)[key], key=lambda row: row["name"]
                )
        except (OSError, ValueError, KeyError) as error:
            message = f"Independent {collection} read failed ({type(error).__name__})."
            raise ValueError(message) from None

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as executor:
        return context["id"], dict(executor.map(get, COLLECTIONS.items()))


def _bindings(source: Inventory) -> dict[str, str]:
    group = next(
        row for row in source["groups"] if row["usernames"] and row["namespace_roles"]
    )
    api_groups = {
        row["name"] for row in source["apiGroups"] if row["get_spec"]["elements"]
    }
    role = next(
        row for row in source["roles"] if api_groups.intersection(row["api_groups"])
    )
    terms = sorted(
        {
            part
            for row in source["roles"]
            for part in row["name"].split("-")
            if len(part) >= _MIN_WORD
        }
    )
    return {
        "owner": next(row["name"] for row in source["users"] if row["domain_owner"]),
        "group": group["name"],
        "namespace": min(role["namespace"] for role in group["namespace_roles"]),
        "role": role["name"],
        "apiGroup": min(api_groups.intersection(role["api_groups"])),
        "credential": next(row["name"] for row in source["serviceCredentials"]),
        "tenantAccess": next(
            row["name"]
            for row in source["tenantAccess"]
            if row["get_spec"]["status"] == "PENDING"
        ),
        "roleSearch": next(
            term
            for term in terms
            if sum(term in row["name"] for row in source["roles"]) >= _AMBIGUITY
        ),
    }


def _expand(value: object, values: dict[str, str]) -> object:
    if isinstance(value, str):
        return re.sub(r"\{\{(\w+)\}\}", lambda match: values[match[1]], value)
    if isinstance(value, list):
        return [_expand(item, values) for item in value]
    if isinstance(value, dict):
        return {key: _expand(item, values) for key, item in value.items()}
    return value


def _expected_status(collection: str, raw: Record, now: dt.datetime) -> str:
    if collection == "users":
        return "disabled" if raw["disabled"] else "active"
    if collection == "tenantAccess":
        return raw["get_spec"]["status"].lower()
    expiry = dt.datetime.fromisoformat(raw["expiry_timestamp"])
    return "expired" if expiry <= now else "active" if raw["active"] else "inactive"


def _same_values(actual: list[object], expected: list[object]) -> bool:
    # Order is not part of any IAM relationship, and profile redactions are opaque.
    received = [json.dumps(item, sort_keys=True) for item in actual]
    reference = {json.dumps(item, sort_keys=True) for item in expected}
    return len(actual) == len(expected) and all(
        _MASK.search(item) or item in reference for item in received
    )


def _matching_rows(
    call: Record, source: Inventory, now: dt.datetime
) -> dict[str, Record]:
    collection = call["collection"]
    filters = call.get("filters", {})
    return {
        row["name"]: row
        for row in source[collection]
        if (call["action"] != "show" or row["name"] == call["name"])
        and (
            "status" not in filters
            or _expected_status(collection, row, now) == filters["status"]
        )
        and (
            "search" not in filters or filters["search"].lower() in row["name"].lower()
        )
        and (
            "tenantOwner" not in filters
            or row["domain_owner"] == filters["tenantOwner"]
        )
    }


def _verify_row(
    collection: str,
    action: str,
    row: Record,
    raw: Record,
    source: Inventory,
    now: dt.datetime,
) -> bool:
    if collection == "users":
        return (
            _same_values(row["groups"], raw["group_names"])
            and _same_values(row["assignments"], raw["namespace_roles"])
            and row["tenantOwner"] == raw["domain_owner"]
            and row["type"] == raw["type"]
            and row["status"].lower() == _expected_status(collection, raw, now)
        )
    if collection == "groups":
        return (
            row["users"] == len(raw["usernames"])
            and _same_values(row["assignments"], raw["namespace_roles"])
            and row["description"] == raw["description"].strip()
            and row["type"] == raw["sync_mode"]
            and (action != "show" or _same_values(row["members"], raw["usernames"]))
        )
    if collection == "roles":
        return (
            _same_values(row["apiGroups"], raw["api_groups"])
            and row["directUsers"]
            == sum(
                any(item["role"] == row["name"] for item in user["namespace_roles"])
                for user in source["users"]
            )
            and set(row["groups"])
            == {
                group["name"]
                for group in source["groups"]
                if any(item["role"] == row["name"] for item in group["namespace_roles"])
            }
        )
    if collection == "apiGroups":
        return row["elements"] == len(raw["get_spec"]["elements"])
    if collection == "tenantAccess":
        return (
            row["tenantId"] == raw["get_spec"]["tenant_id"]
            and row["status"] == raw["get_spec"]["status"]
            and row["groups"]
            == [item["name"] for item in raw["get_spec"]["allowed_groups"]]
        )
    return (
        row["email"] == raw["user_email"]
        and row["expiry"] == raw["expiry_timestamp"]
        and row["created"] == raw["create_timestamp"]
        and row["type"] == raw["type"]
        and _same_values(row["groups"], raw["user_group_names"])
        and row["status"].lower() == _expected_status(collection, raw, now)
    )


def _verify_report(
    call: Record,
    report: Record,
    source: Inventory,
    profile: str,
    now: dt.datetime,
) -> bool:
    action = call["action"]
    requests = report["requests"]
    reads_verified = bool(requests) and all(
        request["requestId"] and request["status"] == HTTPStatus.OK
        for request in requests
    )
    if (
        report["schemaVersion"] != 1
        or report["scope"] != {"tenant": "f5-sales-demo", "contextName": profile}
        or report["action"] != action
        or report["completeness"] != "complete"
        or not reads_verified
    ):
        return False
    base = f"{CONSOLE}/web/workspaces/administration/iam"
    links = {link["url"] for link in report["consoleLinks"]}
    if action == "overview":
        return {row["collection"]: row["count"] for row in report["availability"]} == {
            key: len(rows) for key, rows in source.items()
        } and links == {f"{base}/{value[2]}" for value in COLLECTIONS.values()}
    collection = call["collection"]
    expected = _matching_rows(call, source, now)
    rows = report["rows"]
    filters = dict(report["filters"])
    if filters.get("status") == "all":
        filters.pop("status")
    if (
        report["collection"] != collection
        or links != {f"{base}/{COLLECTIONS[collection][2]}"}
        or filters != call.get("filters", {})
        or report["counts"]
        != {
            "inventory": len(source[collection]),
            "matched": len(expected),
            "returned": len(rows),
        }
        or len(rows) != len({row["name"] for row in rows})
    ):
        return False
    if action == "list":
        page, size = call.get("page", 1), call.get("pageSize", 10)
        expected_page = {
            "number": page,
            "size": size,
            "next": page + 1 if len(expected) > page * size else None,
        }
        if report["page"] != expected_page or len(rows) != min(
            size, max(0, len(expected) - (page - 1) * size)
        ):
            return False
    elif report["lookup"] != "found" or len(rows) != 1:
        return False
    return all(
        _verify_row(collection, action, row, expected[row["name"]], source, now)
        if row["name"] in expected
        else _MASK.fullmatch(row["name"]) is not None
        and any(
            _verify_row(collection, action, row, raw, source, now)
            for raw in expected.values()
        )
        for row in rows
    )


def _valid_reuse(
    turn: Record, reports: list[Record], earlier: list[Record], answer: str
) -> bool:
    if not turn.get("reuse") or reports:
        return False
    if turn["calls"]:
        # The preceding full user report already returned the facts for this subset.
        return any(
            report.get("collection") == "users"
            and report["completeness"] == "complete"
            and not report["filters"]
            and report["counts"]["inventory"] == report["counts"]["returned"]
            and "owner" in answer.lower()
            for report in earlier
        )
    return bool(answer)


def _user_prompt_matches(content: str | list[Record], prompt: str) -> bool:
    return (
        content == prompt
        if isinstance(content, str)
        else any(part.get("text") == prompt for part in content)
    )


def _verify_journal(
    path: Path,
    conversation: Record,
    source: Inventory,
    profile: str,
    provider: str,
    model: str,
) -> bool:
    messages = []
    for line in path.read_text().splitlines():
        entry = json.loads(line)
        if entry.get("type") == "message":
            messages.append(entry["message"])
    starts = [i for i, message in enumerate(messages) if message["role"] == "user"]
    if len(starts) != len(conversation["turns"]):
        return False
    now = dt.datetime.now(dt.UTC)
    earlier: list[Record] = []
    for index, turn in enumerate(conversation["turns"]):
        segment = messages[
            starts[index] : starts[index + 1] if index + 1 < len(starts) else None
        ]
        responses = [message for message in segment if message["role"] == "assistant"]
        if (
            not _user_prompt_matches(segment[0]["content"], turn["prompt"])
            or not responses
            or any(
                message.get("provider") != provider or message.get("model") != model
                for message in responses
            )
        ):
            return False
        results = [message for message in segment if message["role"] == "toolResult"]
        if any(message["toolName"] != "xcsh_iam" for message in results):
            return False
        calls = turn["calls"]
        reports = [json.loads(message["content"][0]["text"]) for message in results]
        answer = " ".join(
            part.get("text", "")
            for part in responses[-1].get("content", [])
            if part.get("type") == "text"
        )
        if not _valid_reuse(turn, reports, earlier, answer) and (
            len(reports) != len(calls)
            or any(
                not any(
                    _verify_report(call, report, source, profile, now)
                    for report in reports
                )
                for call in calls
            )
        ):
            return False
        earlier.extend(reports)
    return True


def _main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--binary", required=True, help="Verified absolute xcsh launcher path"
    )
    parser.add_argument("--conversation")
    parser.add_argument("--journal", type=Path)
    parser.add_argument("--provider")
    parser.add_argument("--model")
    options = parser.parse_args()
    if not Path(options.binary).is_absolute():
        parser.error("--binary must be absolute")
    profile, source = _inventory(options.binary)
    corpus = cast("Record", _expand(json.loads(CORPUS.read_text()), _bindings(source)))
    if options.conversation:
        corpus["conversations"] = [
            item
            for item in corpus["conversations"]
            if item["id"] == options.conversation
        ]
    if options.journal:
        if (
            len(corpus["conversations"]) != 1
            or not options.provider
            or not options.model
        ):
            parser.error(
                "Journal validation requires one conversation and its exact provider and model"
            )
        try:
            passed = _verify_journal(
                options.journal,
                corpus["conversations"][0],
                source,
                profile,
                options.provider,
                options.model,
            )
        except (KeyError, ValueError, TypeError, IndexError):
            passed = False
        # Print no prompts, row values, context credentials, or journal paths.
        sys.stdout.write(
            json.dumps(
                {"conversation": options.conversation, "journalVerified": passed}
            )
            + "\n"
        )
        return 0 if passed else 1
    sys.stdout.write(json.dumps(corpus) + "\n")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(_main())
    except (ValueError, StopIteration) as error:
        raise SystemExit(
            "IAM replay prerequisites unavailable."
            if isinstance(error, StopIteration)
            else str(error)
        ) from None
