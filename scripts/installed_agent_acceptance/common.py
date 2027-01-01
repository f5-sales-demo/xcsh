"""Installed executable acceptance: common."""

from __future__ import annotations

import hashlib
import json
import pathlib
import re
from typing import Any, NoReturn


class AcceptanceError(Exception):
    """Observed evidence failed a required acceptance condition."""


Json = dict[str, Any]
MAX_API_ATTEMPTS = 2
MIN_TIMEOUT_MS = 29_000
MAX_TIMEOUT_MS = 35_000
ERASE_WHOLE_LINE = 2
PRINTABLE_CHARACTER = 32


def fail(message: str, *, cause: BaseException | None = None) -> NoReturn:
    """Reject evidence with a stable reason while preserving a private cause."""
    raise AcceptanceError(message) from cause


CONTEXT_IDS = {
    "context-a": "490aa644-40e2-4078-9ab2-1dbacaa6ca5d",
    "context-b": "500e4b22-3789-4daa-8638-bca75160c1f9",
}
PROJECT_CONTEXT_ID = "00607999-80a4-403b-85c0-8b846f5cf887"
CONTEXT_A = f"127@{CONTEXT_IDS['context-a']}"
CONTEXT_B = f"127@{CONTEXT_IDS['context-b']}"
SAVED_CONNECTION_VERSION = 5
WORKSPACE_SCENARIOS = {"explicit", "transition", "cached-shell"}
API_PATH = "/api/config/namespaces/{namespace}/http_loadbalancers"
WORKSPACE_PROMPT = (
    "Use xcsh_api to list the fixture's HTTP load balancers with a GET to "
    f"{API_PATH}. Keep namespace "
    "substitution bound to this conversation and disable discovery expansion. "
    "Return only a JSON object with namespace, apiStatus, outcome, and resourceNames "
    "using the native tool result. Do not retry the tool manually."
)
SHELL_COMMAND = (
    "printf 'NS=%s LOGIN=%s REGION=%s STALE=%s TIMEOUT=%s\\n' "
    '"${XCSH_NAMESPACE-unset}" "${XCSH_USERNAME-unset}" "${XCSH_REGION-unset}" '
    '"${XCSH_STALE-unset}" "${XCSH_PLUGIN_GIT_TIMEOUT_MS-unset}"'
)

PROMPT = (
    "Inspect the current context using xcsh_login with action=status. Keep the current selection; do not activate another context. "
    "Run exactly this command with the bash tool, without changing it:\n```bash\n"
    + SHELL_COMMAND
    + "\n```\n"
    "Finish those two tools before the API call. Use xcsh_api to list the fixture's HTTP load balancers through "
    + API_PATH
    + ", leaving namespace substitution to the current context and disabling discovery expansion. "
    "Return only one JSON object with namespace, apiStatus (HTTP status, 0 for transport failure, null for local rejection), "
    "outcome (success, empty or error), and resourceNames (observed names, or an empty array on empty/error). Do not retry tools manually."
)

SCENARIOS = [
    "explicit",
    "automatic-startup",
    "guided",
    "guided-manual",
    "cancelled",
    "repeated",
    "transition",
    "cached-shell",
    "override",
    "environment",
    "environment-name-guard",
    "environment-missing-token",
    "no-context",
    "nonexistent",
    "missing-token",
    "auth-error",
    "offline",
    "http-401",
    "http-403",
    "http-404",
    "http-429",
    "http-503",
    "timeout",
    "refused",
    "empty",
    "admitted-namespace",
    "admitted-context",
    "plugin-success",
    "plugin-failure",
    "search-match",
    "search-no-match",
    "search-invalid",
    "provider-failure",
    "provider-malformed",
    "provider-missing-tool",
]
NEGATIVE_SCENARIOS = set(SCENARIOS[-3:])
CONTEXT_ADMISSION_MAJOR_VERSION = 35
CONTEXT_ADMISSION_SCENARIOS = {
    "environment",
    "environment-name-guard",
    "environment-missing-token",
    "no-context",
    "auth-error",
    "offline",
}
CONTEXT_REQUIRED = "Select an authenticated F5 XC login profile with /login, then resubmit your request."


def expects_context_admission(scenario: str, version: str) -> bool:
    """Published release v35 first requires an authenticated saved XC login profile."""
    major = version.removeprefix("xcsh/").partition(".")[0]
    return (
        scenario in CONTEXT_ADMISSION_SCENARIOS
        and major.isascii()
        and major.isdecimal()
        and int(major) >= CONTEXT_ADMISSION_MAJOR_VERSION
    )


CONTEXT_CHANGED = (
    "The active F5 XC login profile or namespace changed. "
    "Resubmit the request in the intended scope."
)
NAMESPACE_CONTEXT_GUIDANCE = (
    "Choose an F5 XC profile with /login first.",
    CONTEXT_REQUIRED,
)


def expects_namespace_revocation(scenario: str, version: str) -> bool:
    """Published v35.3.1 first stops retries after a namespace switch."""
    match = re.match(r"(?:xcsh/)?([0-9]+)\.([0-9]+)\.([0-9]+)(?:$|[-+])", version)
    return (
        scenario == "admitted-namespace"
        and match is not None
        and tuple(map(int, match.groups())) >= (35, 3, 1)
    )


def text_content(message: Json) -> str:
    """Extract only textual content from an agent message."""
    content = message.get("content", [])
    if isinstance(content, str):
        return content
    return "\n".join(c.get("text", "") for c in content if c.get("type") == "text")


def digest(path: pathlib.Path) -> str:
    """Hash a file incrementally without retaining its bytes in memory."""
    h = hashlib.sha256()
    with pathlib.Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def print_case_result(label: str, receipt: Json) -> None:
    """Log the public case result and the same safe diagnostic as its receipt."""
    suffix = (
        f" ({receipt['failureStage']}, {receipt['failureType']})"
        if "failureStage" in receipt
        else ""
    )
    diagnostic = receipt.get("diagnostic")
    if receipt["result"] == "fail" and diagnostic:
        suffix += " " + json.dumps(diagnostic, sort_keys=True)
    print(f"{label}: {receipt['result']}{suffix}", flush=True)


def write_json(path: pathlib.Path, value: Any) -> None:
    """Write a private or allowlisted receipt with a complete final newline."""
    path.write_text(json.dumps(value, indent=2, ensure_ascii=True) + "\n")


def require(condition: object, reason: str) -> None:
    """Reject an unproven acceptance condition."""
    if not condition:
        fail(reason)
