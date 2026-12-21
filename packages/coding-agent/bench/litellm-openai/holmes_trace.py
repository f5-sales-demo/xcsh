# ruff: noqa: INP001
"""Project signed xcsh protocol events into bounded benchmark observations."""

import json
import re
from collections import defaultdict
from collections.abc import Iterable, Iterator
from pathlib import Path

from holmes_eval import JSON

ORIGIN_POOL_TEMPLATE = "/api/config/namespaces/{namespace}/origin_pools/{name}"
OBJECT_NAME = r"[a-zA-Z0-9][a-zA-Z0-9-]{0,62}"
ORIGIN_POOL_PATH = re.compile(
    ORIGIN_POOL_TEMPLATE.replace("{namespace}", OBJECT_NAME).replace(
        "{name}", OBJECT_NAME
    )
)
LOCAL_TEXT_PATH = re.compile(
    r"(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.(?:md|txt)", re.IGNORECASE
)
DEFAULT_READ_TIMEOUT = 20


def events(stdout: str) -> Iterator[JSON]:
    """Decode only normal xcsh JSON event lines."""
    for line in stdout.splitlines():
        if line.startswith("{"):
            payload = json.loads(line)
            if isinstance(payload, dict):
                yield payload


def final_answers(trace: Iterable[JSON]) -> Iterator[tuple[str, str]]:
    """Return substantive assistant publications with a final stop."""
    for event in trace:
        message = event.get("message", {})
        if event.get("type") == "message_end" and message.get("role") == "assistant":
            text = "".join(
                chunk.get("text", "")
                for chunk in message["content"]
                if chunk["type"] == "text" and chunk.get("phase") != "commentary"
            )
            if text.strip() and not any(
                chunk["type"] == "toolCall" for chunk in message["content"]
            ):
                yield message.get("stopReason"), text


def effective_arguments(
    tool: str, arguments: JSON, workspace: Path, prepared: bool
) -> JSON:
    """Project only the verified equivalents for the supported read fixtures."""
    args = arguments.copy()
    target = args.get("path")
    if not isinstance(target, str):
        return args
    if tool == "read":
        path = Path(target)
        if path.is_absolute() and path.resolve().is_relative_to(workspace):
            args["path"] = str(path.resolve().relative_to(workspace))
        if not prepared and LOCAL_TEXT_PATH.fullmatch(args["path"]):
            if args.get("sel") == "":
                args.pop("sel")
            timeout = args.get("timeout")
            if type(timeout) in (int, float) and timeout == DEFAULT_READ_TIMEOUT:
                args.pop("timeout")
    if tool == "xcsh_api" and args.get("method") == "GET":
        params = args.get("params")
        if (
            not prepared
            and target == ORIGIN_POOL_TEMPLATE
            and isinstance(params, dict)
            and params.keys() == {"namespace", "name"}
            and all(
                isinstance(value, str) and re.fullmatch(OBJECT_NAME, value)
                for value in params.values()
            )
        ):
            args["path"] = ORIGIN_POOL_TEMPLATE.format_map(params)
            args.pop("params")
        if (
            ORIGIN_POOL_PATH.fullmatch(args["path"])
            and args.get("expandDiscovery") is False
        ):
            args.pop("expandDiscovery")
    return args


def confirmed_markdown_read(
    trace: Iterable[JSON], workspace: Path, target: str, expected_text: str
) -> bool:
    """Require the complete frozen Markdown text from the intended local file."""
    read_ids = set()
    results = []
    for event in trace:
        if (
            event.get("type") == "tool_execution_start"
            and event.get("toolName") == "read"
        ):
            read_ids.add(event["toolCallId"])
        if (
            event.get("type") == "tool_execution_end"
            and event["toolCallId"] in read_ids
        ):
            results.append(event)
    if len(results) != 1 or results[0].get("isError") is not False:
        return False
    result = results[0]["result"]
    details = result.get("details") or {}
    source = (details.get("meta") or {}).get("source") or {}
    resolved = details.get("resolvedPath") or (
        source.get("value") if source.get("type") == "path" else None
    )
    return (
        isinstance(resolved, str)
        and Path(resolved).is_absolute()
        and Path(resolved).resolve() == workspace / target
        and "chunk" not in details
        and "suffixResolution" not in details
        and not (details.get("truncation") or {}).get("truncated")
        and result.get("content") == [{"type": "text", "text": expected_text}]
    )


def executed_calls(
    trace: Iterable[JSON],
    workspace: Path,
    *,
    verified_markdown: str | None = None,
    adapter: str | None = None,
) -> list[JSON]:
    """Join actual execution starts and ends by the invocation id."""
    calls = {}
    cancelled: set[str] = set()
    acknowledged: set[str] = set()
    for event in trace:
        kind = event.get("type")
        if kind == "tool_execution_start":
            tool = event["toolName"]
            call_id = event["toolCallId"]
            prepared = call_id.startswith("call_holmes_")
            arguments = effective_arguments(tool, event["args"], workspace, prepared)
            if (
                tool == "read"
                and not prepared
                and verified_markdown
                and arguments == {"path": verified_markdown, "sel": "raw"}
            ):
                arguments.pop("sel")
            calls[call_id] = {
                "tool": tool,
                "arguments": arguments,
                "status": "unfinished",
            }
        elif kind == "tool_execution_end" and event["toolCallId"] in calls:
            call_id = event["toolCallId"]
            calls[call_id]["status"] = "failed" if event["isError"] else "completed"
            if adapter and event["isError"]:
                texts = [
                    item.get("text", "")
                    for item in event["result"].get("content", [])
                    if item.get("type") == "text"
                ]
                if (
                    adapter == "denied"
                    and calls[call_id]["tool"] == "read"
                    and any(
                        "outside the active tenant workspace" in text
                        or "protected tenant or credential state" in text
                        for text in texts
                    )
                ):
                    calls[call_id]["status"] = "denied"
                if (
                    adapter == "cancelled"
                    and calls[call_id]["tool"] == "xcsh_api"
                    and "Request cancelled." in texts
                ):
                    cancelled.add(call_id)
        elif kind == "fixture_cancellation" and adapter == "cancelled":
            acknowledged.add(event["toolCallId"])
    for call_id in cancelled & acknowledged:
        calls[call_id]["status"] = "cancelled"
    return list(calls.values())


def evidence_counts(path: Path) -> tuple[dict[str, int], list[JSON]]:
    """Keep outcome counts and structured decisions without raw questions or tool data."""
    counts: defaultdict[str, int] = defaultdict(int)
    intent: list[JSON] = []
    if path.exists():
        for entry in events(path.read_text(encoding="utf-8")):
            kind = entry.get("type")
            if kind == "holmes_read_evidence":
                counts[entry["status"]] += 1
            if kind == "holmes_intent":
                intent.append(
                    {
                        key: entry[key]
                        for key in ("source", "recipe", "plannedReads", "unresolved")
                        if key in entry
                    }
                )
            if kind == "holmes_intent_classifier":
                intent.append(
                    {key: entry[key] for key in ("model", "stop") if key in entry}
                )
    return dict(counts), intent
