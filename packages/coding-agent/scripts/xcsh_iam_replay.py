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
                return collection, json.load(response)[key]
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
        "namespace": group["namespace_roles"][0]["namespace"],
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


def _verify_report(  # noqa: PLR0911
    call: Record,
    report: Record,
    source: Inventory,
    profile: str,
    now: dt.datetime,
) -> bool:
    if report["schemaVersion"] != 1 or report["scope"] != {
        "tenant": "f5-sales-demo",
        "contextName": profile,
    }:
        return False
    action = call["action"]
    if (
        report["action"] != action
        or report["completeness"] != "complete"
        or not report["requests"]
    ):
        return False
    if any(
        not request["requestId"] or request["status"] != HTTPStatus.OK
        for request in report["requests"]
    ):
        return False
    if action == "overview":
        return {row["collection"]: row["count"] for row in report["availability"]} == {
            key: len(rows) for key, rows in source.items()
        } and {link["url"] for link in report["consoleLinks"]} == {
            f"{CONSOLE}/web/workspaces/administration/iam/{value[2]}"
            for value in COLLECTIONS.values()
        }
    collection = call["collection"]
    if report["collection"] != collection:
        return False
    url = f"{CONSOLE}/web/workspaces/administration/iam/{COLLECTIONS[collection][2]}"
    if [link["url"] for link in report["consoleLinks"]] != [url]:
        return False
    filters = call.get("filters", {})
    rows = {}
    for raw in source[collection]:
        name = raw["name"]
        if action == "show" and name != call["name"]:
            continue
        if (
            "status" in filters
            and _expected_status(collection, raw, now) != filters["status"]
        ):
            continue
        if "search" in filters and filters["search"].lower() not in name.lower():
            continue
        if "tenantOwner" in filters and raw["domain_owner"] != filters["tenantOwner"]:
            continue
        rows[name] = raw
    if report["filters"] != filters or report["counts"]["matched"] != len(rows):
        return False
    page = call.get("page", 1)
    size = call.get("pageSize", 10)
    if action == "list":
        expected_page = {
            "number": page,
            "size": size,
            "next": page + 1 if len(rows) > page * size else None,
        }
        if report["page"] != expected_page:
            return False
        if len(report["rows"]) != min(size, max(0, len(rows) - (page - 1) * size)):
            return False
    if action == "show" and (report["lookup"] != "found" or len(report["rows"]) != 1):
        return False
    for row in report["rows"]:
        matched = rows.get(row["name"])
        if matched is None:
            return False
        raw = matched
        if collection == "users" and (
            row["groups"] != raw["group_names"]
            or row["assignments"] != raw["namespace_roles"]
            or row["tenantOwner"] != raw["domain_owner"]
        ):
            return False
        if collection == "groups" and (
            row["users"] != len(raw["usernames"])
            or (action == "show" and row["members"] != raw["usernames"])
        ):
            return False
        if collection == "roles" and (
            row["apiGroups"] != raw["api_groups"]
            or row["directUsers"]
            != sum(
                any(item["role"] == row["name"] for item in user["namespace_roles"])
                for user in source["users"]
            )
        ):
            return False
        if collection == "apiGroups" and row["elements"] != len(
            raw["get_spec"]["elements"]
        ):
            return False
        if collection == "tenantAccess" and (
            row["tenantId"] != raw["get_spec"]["tenant_id"]
            or row["status"] != raw["get_spec"]["status"]
            or row["groups"]
            != [item["name"] for item in raw["get_spec"]["allowed_groups"]]
        ):
            return False
        if collection == "serviceCredentials" and (
            row["email"] != raw["user_email"]
            or row["expiry"] != raw["expiry_timestamp"]
            or row["status"].lower() != _expected_status(collection, raw, now)
        ):
            return False
    return True


def _verify_journal(  # noqa: PLR0911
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
    for index, turn in enumerate(conversation["turns"]):
        segment = messages[
            starts[index] : starts[index + 1] if index + 1 < len(starts) else None
        ]
        if turn["prompt"] not in [
            part.get("text") for part in segment[0]["content"] if isinstance(part, dict)
        ]:
            return False
        responses = [message for message in segment if message["role"] == "assistant"]
        if not responses or any(
            message.get("provider") != provider or message.get("model") != model
            for message in responses
        ):
            return False
        results = [message for message in segment if message["role"] == "toolResult"]
        if any(message["toolName"] != "xcsh_iam" for message in results):
            return False
        calls = turn["calls"]
        reports = [json.loads(message["content"][0]["text"]) for message in results]
        if turn.get("reuse") and not calls:
            if reports and not all(
                report["action"] in ("list", "show") for report in reports
            ):
                return False
        elif len(reports) != len(calls) or any(
            not any(
                _verify_report(call, report, source, profile, now) for report in reports
            )
            for call in calls
        ):
            return False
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
