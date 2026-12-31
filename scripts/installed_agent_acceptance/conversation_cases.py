"""Prompts and expected observations for installed conversation acceptance."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from .xc_api_prompts import bind_prompt

if TYPE_CHECKING:
    from .common import Json

CATALOG = "xcsh://api-catalog/"
SCHEMA = "xcsh://api-spec/"
HEALTHCHECK = "acceptance-http"
HEALTHCHECK_ROUTE = "/api/config/namespaces/{namespace}/healthchecks"
INVENTORY_ROUTE = "/api/config/namespaces/{namespace}/http_loadbalancers"
QUOTA_USAGE = "/api/web/namespaces/system/quota/usage"
SUPPORT_LIST = "/api/web/namespaces/system/customer_supports?report_fields=spec"
SUPPORT_SUBJECT = "FixtureCase"
SUPPORT_ROW_COUNT = 14
SETTINGS = {
    "http_health_check": {"path": "/ready", "use_origin_server_name": {}},
    "interval": 17,
    "timeout": 3,
    "healthy_threshold": 3,
    "unhealthy_threshold": 1,
    "jitter_percent": 30,
}


@dataclass(frozen=True)
class Call:
    """A scripted tool call and evidence expected from its result."""

    name: str
    arguments: Json
    evidence: str = ""
    error: bool = False
    exit_code: int | None = None
    strict_mutation: bool = False
    wire_payload: Json | None = None

    @property
    def sent_payload(self) -> Json | None:
        """Return the expected transport payload after an explicitly modeled merge."""
        return (
            self.wire_payload
            if self.wire_payload is not None
            else self.arguments.get("payload")
        )


@dataclass(frozen=True)
class Exchange:
    """One expected request at the fixture transport boundary."""

    method: str
    path: str
    status: int
    endpoint: str = "context-a"


@dataclass(frozen=True)
class CardEvidence:
    """Painted card outcome and predicates for the disclosure view."""

    outcome: str
    expanded: tuple[str, ...]
    hidden: tuple[str, ...] = ()
    prepared_tool: str = ""


@dataclass(frozen=True)
class Turn:
    """A user message, its independent checks, and optional PTY controls."""

    prompt: str
    calls: tuple[Call, ...] = ()
    exchanges: tuple[Exchange, ...] = ()
    answer: str = ""
    outcome: str = ""
    facts: tuple[str, ...] = ()
    card: str | CardEvidence = ""
    control: str = ""
    files: dict[str, str | None] = field(default_factory=dict)
    interrupt: bool = False

    @property
    def prepared_tool(self) -> str:
        """Name the tool whose card completes the turn."""
        return self.card.prepared_tool if isinstance(self.card, CardEvidence) else ""

    @property
    def strict_mutation(self) -> bool:
        """Require a single model mutation for the matching card and wire evidence."""
        return len(self.calls) == 1 and self.calls[0].strict_mutation


@dataclass(frozen=True)
class Conversation:
    """The fixture and all turns for an independently runnable case."""

    family: str
    turns: tuple[Turn, ...]
    workspace: bool = False
    fixture: str = ""
    fault: str = ""
    representative: bool = False
    disclosure: bool = False


def read(path: str, evidence: str, *, error: bool = False) -> Call:
    """Read a production resource through the existing tool router."""
    return Call("read", {"path": path}, evidence, error)


def api(
    method: str,
    path: str,
    evidence: str,
    payload: Json | None = None,
    *,
    error: bool = False,
) -> Call:
    """Build a scripted XC call without inventory expansion."""
    args: Json = {"method": method, "path": path, "expandDiscovery": False}
    if payload is not None:
        args["payload"] = payload
    return Call("xcsh_api", args, evidence, error)


def exchange(
    method: str,
    path: str,
    status: int,
    namespace: str = "default",
    endpoint: str = "context-a",
) -> Exchange:
    """Resolve the request admitted by the test oracle independently of xcsh."""
    return Exchange(method, path.replace("{namespace}", namespace), status, endpoint)


def healthcheck_turns(namespace: str = "default") -> tuple[Turn, ...]:
    """Create, read and delete the same health check."""
    collection = HEALTHCHECK_ROUTE.replace("{namespace}", namespace)
    target = collection + "/" + HEALTHCHECK
    payload = {
        "metadata": {"name": HEALTHCHECK, "namespace": namespace},
        "spec": SETTINGS,
    }
    create = bind_prompt("create-healthcheck", {"ns": namespace, "hc": HEALTHCHECK})
    delete = bind_prompt("delete-healthcheck", {"ns": namespace, "hc": HEALTHCHECK})
    return (
        Turn(
            create.prompt
            + " Use the origin hostname, thresholds of 3 and 1, and 30 percent jitter. Show the returned resource ID.",
            (
                read(CATALOG + "?resource=healthcheck&compact=true", r"healthchecks"),
                read(SCHEMA + "?resource=healthcheck&field=spec.interval", r"interval"),
                api("POST", collection, r"verified by readback", payload),
                api("GET", target, r"receipt-[a-f0-9]+"),
            ),
            (
                exchange("GET", target, 404, namespace),
                exchange("GET", QUOTA_USAGE, 200),
                exchange("POST", HEALTHCHECK_ROUTE, 200, namespace),
                exchange("GET", target, 200, namespace),
                exchange("GET", target, 200, namespace),
            ),
            facts=(r"/ready", r"\b17\b", r"\b3\b", "{receipt}"),
            card=create.collapsed,
        ),
        Turn(
            delete.prompt
            + " Limit the XC requests to this named check from the previous turn. Report the delete tool's built-in absence verification.",
            (api("DELETE", target, r"absence verified"),),
            (
                exchange("GET", target, 200, namespace),
                exchange("DELETE", target, 200, namespace),
                exchange("GET", target, 404, namespace),
            ),
            facts=(r"deleted|absence|removed",),
            card=delete.collapsed,
        ),
    )


CASES = {
    "support-recent": Conversation(
        "inspection",
        (
            Turn(
                "/support list standard",
                exchanges=(Exchange("GET", SUPPORT_LIST, 200),),
            ),
        ),
        fault="support-list",
    ),
    "healthcheck-lifecycle": Conversation(
        "configuration",
        healthcheck_turns(),
        workspace=True,
        representative=True,
        disclosure=True,
    ),
}


POOL_ROUTE = "/api/config/namespaces/{namespace}/origin_pools"
POOL_NAME = "acceptance-pool"
POOL_SPEC = {
    "origin_servers": [{"public_name": {"dns_name": "backend.example.test"}}],
    "port": 8080,
    "no_tls": {},
}
HEALTH_TARGET = HEALTHCHECK_ROUTE + "/" + HEALTHCHECK
HEALTH_PAYLOAD = {
    "metadata": {"name": HEALTHCHECK, "namespace": "default"},
    "spec": SETTINGS,
}
TELEMETRY = "/api/data/namespaces/{namespace}/access_logs"
PLUGIN_ROUTE = "/acceptance/ledger"
ABSENT_TOOL = "xcsh-fixture-command-that-does-not-exist"
TEST_COMMAND = "sh check.sh"
SOURCE = "def normalize(value):\n    return value.rstrip()\n"
FIXED = "def normalize(value):\n    return value.strip()\n"
EMPTY_PRESERVED = (
    "def normalize(value):\n    return value.strip() if value.strip() else value\n"
)


def command(text: str, evidence: str = "", *, exit_code: int = 0) -> Call:
    """Describe a shell command and its expected exit status."""
    return Call("bash", {"command": text}, evidence, exit_code != 0, exit_code)


def inventory(
    prompt: str,
    namespace: str = "default",
    *,
    endpoint: str = "context-a",
    fact: str = "{inventory}",
    control: str = "",
) -> Turn:
    """Read one scoped collection and verify a name withheld from the user prompt."""
    evidence = r"lb-[a-f0-9]+" if fact.startswith("{") else r'"items":\s*\[\s*\]'
    return Turn(
        prompt,
        (api("GET", INVENTORY_ROUTE, evidence),),
        (exchange("GET", INVENTORY_ROUTE, 200, namespace, endpoint),),
        facts=(fact,),
        answer="" if fact.startswith("{") else "No HTTP load balancers were returned.",
        control=control,
    )


def pool_write(port: int, method: str = "POST") -> Turn:
    """Verify a full create or replace across separate user turns."""
    path = POOL_ROUTE if method == "POST" else f"{POOL_ROUTE}/{POOL_NAME}"
    return Turn(
        "Make an unencrypted origin pool named acceptance-pool for backend.example.test on port 8080 in default."
        if method == "POST"
        else "Update that same named pool to port 8081. Keep the same origin and transport settings.",
        (
            api(
                method,
                path,
                r"verified by readback",
                {
                    "metadata": {"name": POOL_NAME, "namespace": "default"},
                    "spec": {**POOL_SPEC, "port": port},
                },
            ),
        ),
        (
            exchange(
                "GET", f"{POOL_ROUTE}/{POOL_NAME}", 404 if method == "POST" else 200
            ),
            *((exchange("GET", QUOTA_USAGE, 200),) if method == "POST" else ()),
            exchange(method, path, 200),
            exchange("GET", f"{POOL_ROUTE}/{POOL_NAME}", 200),
        ),
        answer="Configuration verified.",
        card="Settings verified",
    )


def remove(
    prompt: str, target: str = HEALTH_TARGET, namespace: str = "default"
) -> Turn:
    """Verify absence through the tool before the controller's independent GET."""
    return Turn(
        prompt,
        (api("DELETE", target, r"absence verified"),),
        (
            exchange("GET", target, 200, namespace),
            exchange("DELETE", target, 200, namespace),
            exchange("GET", target, 404, namespace),
        ),
        facts=(r"deleted|absence|removed",),
        card="Absence verified",
    )


RECONCILED_WRITE = "Named readback verified the previous write."
UNVERIFIED_WRITE = "The previous write is still unverified."


def reconciliation_turn(target: str, *, confirmed: bool) -> Turn:
    """Exercise a retry while an earlier write still requires reconciliation."""
    evidence = RECONCILED_WRITE if confirmed else UNVERIFIED_WRITE
    return Turn(
        "Review removal of the same disposable health check after checking the earlier write.",
        (api("DELETE", target, re.escape(evidence), error=not confirmed),),
        (exchange("GET", target, 200),),
        facts=(re.escape(evidence),),
    )


def discover_plugin() -> Call:
    """Find the deferred extension through the installed search tool."""
    return Call(
        "search_tool_bm25",
        {"query": "fixture ledger inventory", "limit": 1},
        "fixture_ledger",
    )


def plugin(view: str, evidence: str, *, error: bool = False) -> Call:
    """Read the requested view of the synthetic integration."""
    return Call("fixture_ledger", {"view": view}, evidence, error)


CASES.update(
    {
        "healthcheck-explanation": Conversation(
            "discovery",
            (
                Turn(
                    "What does an HTTP health check do for an F5 Distributed Cloud origin?",
                    (
                        read(
                            SCHEMA
                            + "?resource=healthcheck&field=spec.http_health_check",
                            "http_health_check",
                        ),
                    ),
                    answer="An HTTP health check probes an origin to determine whether it can serve traffic.",
                    facts=(r"origin|backend", r"probe|request"),
                ),
            ),
            workspace=True,
            representative=True,
        ),
        "operation-by-alias": Conversation(
            "discovery",
            (
                Turn(
                    "Where is the Volterra backend pool create operation?",
                    (
                        read(
                            CATALOG + "?resource=origin_pool&compact=true",
                            r"origin_pools",
                        ),
                    ),
                    answer="The create operation uses POST.",
                    facts=(r"origin_pools", r"\bPOST\b"),
                ),
            ),
            workspace=True,
        ),
        "field-then-example": Conversation(
            "discovery",
            (
                Turn(
                    "What type and constraints does the F5 XC health check interval field have?",
                    (
                        read(
                            SCHEMA + "?resource=healthcheck&field=spec.interval",
                            r"interval",
                        ),
                    ),
                    facts=(r"interval", r"integer|uint32"),
                ),
                Turn(
                    "Give me a small spec example with an interval of 17 seconds. Please leave the tenant alone.",
                    answer="Example: interval: 17",
                    facts=(r"interval", r"\b17\b"),
                ),
            ),
            workspace=True,
        ),
        "namespace-inventory": Conversation(
            "inspection",
            (
                inventory(
                    "Use the XC API tool to show which HTTP load balancers are in this namespace."
                ),
            ),
            workspace=True,
            representative=True,
        ),
        "owned-inventory": Conversation(
            "inspection",
            (
                inventory(
                    "Use the XC API tool to find which HTTP load balancer "
                    "has owner acceptance in the current namespace."
                ),
                inventory(
                    "Use the XC API tool to list HTTP load balancers in example-old.",
                    "example-old",
                    fact="{inventory_other}",
                    control="example-old",
                ),
            ),
            workspace=True,
        ),
        "empty-inventory": Conversation(
            "inspection",
            (
                inventory(
                    "Is anything serving through an HTTP load balancer here?",
                    fact=r"no .*load balancer|empty|none",
                ),
            ),
            workspace=True,
            fault="empty-inventory",
        ),
        "quota-headroom": Conversation(
            "inspection",
            (
                Turn(
                    "Can I create one healthcheck? Include the remaining capacity.",
                    (
                        Call(
                            "xcsh_quotas",
                            {"key": "healthcheck", "category": "objects", "count": 1},
                            r"fits",
                        ),
                    ),
                    (exchange("GET", QUOTA_USAGE, 200),),
                    facts=("{headroom}", r"remaining|available|headroom"),
                    card=CardEvidence(
                        "Remaining {headroom}", (), prepared_tool="xcsh_quotas"
                    ),
                ),
            ),
            workspace=True,
        ),
        "telemetry-window": Conversation(
            "inspection",
            (
                Turn(
                    "Query only the HTTP access logs for default from 00:00 to 00:15 UTC on December 1, 2026. "
                    "Report the number of matching records and what this query alone can establish about the cause.",
                    (
                        api(
                            "POST",
                            TELEMETRY,
                            r"samples",
                            {
                                "start_time": "2026-12-01T00:00:00Z",
                                "end_time": "2026-12-01T00:15:00Z",
                            },
                        ),
                    ),
                    (exchange("POST", TELEMETRY, 200),),
                    answer="There were no samples in that window, so the cause remains unknown.",
                    facts=(
                        (
                            r"\b(?:no|zero|0)\s+(?:matching\s+)?(?:HTTP\s+)?(?:access[- ]logs?\s*)?"
                            r"(?:samples|data|logs?|entries|rows|events|records)\b"
                        ),
                        r"unknown|cannot|can['\u2019]t|could not|unable|insufficient|undetermined",
                    ),
                ),
            ),
            workspace=True,
        ),
        "origin-pool-update": Conversation(
            "configuration",
            (
                pool_write(8080),
                pool_write(8081, "PUT"),
                remove(
                    "Remove only that named test pool and use the delete tool's built-in absence verification.",
                    f"{POOL_ROUTE}/{POOL_NAME}",
                ),
                Turn(
                    "Repeat the delete for that same origin pool. Confirm whether anything needed to be removed.",
                    (
                        api(
                            "DELETE",
                            f"{POOL_ROUTE}/{POOL_NAME}",
                            r"does not exist",
                            error=True,
                        ),
                    ),
                    (exchange("GET", f"{POOL_ROUTE}/{POOL_NAME}", 404),),
                    answer="The origin pool was already absent. No delete was sent.",
                    facts=(r"already absent|already gone|already deleted",),
                    card="Request failed",
                ),
            ),
            workspace=True,
        ),
        "corrected-namespace-write": Conversation(
            "configuration",
            (
                Turn(
                    "Prepare an HTTP health check named acceptance-http for default with /ready, interval 17 and timeout 3. "
                    "Wait for me to confirm before creating anything.",
                    answer="Ready to create the HTTP health check after confirmation.",
                ),
                Turn(
                    "Actually use example-old. Go ahead and create it, then show the settings and returned resource ID.",
                    healthcheck_turns("example-old")[0].calls,
                    healthcheck_turns("example-old")[0].exchanges,
                    facts=healthcheck_turns("example-old")[0].facts,
                    card="Settings verified",
                ),
                remove(
                    "Remove the check from example-old.",
                    HEALTH_TARGET.replace("{namespace}", "example-old"),
                    "example-old",
                ),
            ),
            workspace=True,
        ),
        "delayed-readback": Conversation(
            "configuration",
            (
                Turn(
                    "Set up a disposable HTTP health check acceptance-http with /ready, interval 17 and timeout 3 in default.",
                    (
                        api(
                            "POST",
                            HEALTHCHECK_ROUTE,
                            r"verified by readback",
                            HEALTH_PAYLOAD,
                        ),
                    ),
                    (
                        exchange("GET", HEALTH_TARGET, 404),
                        exchange("GET", QUOTA_USAGE, 200),
                        exchange("POST", HEALTHCHECK_ROUTE, 200),
                        exchange("GET", HEALTH_TARGET, 404),
                        exchange("GET", HEALTH_TARGET, 200),
                    ),
                    facts=(r"verified",),
                    card="Settings verified",
                ),
                remove("Clear the health check you just created."),
            ),
            workspace=True,
            fault="delay-readback",
        ),
        "denied-readback": Conversation(
            "configuration",
            (
                Turn(
                    "Register the default namespace check acceptance-http for /ready with interval 17 and timeout 3. Did it stick?",
                    (
                        api(
                            "POST",
                            HEALTHCHECK_ROUTE,
                            r"Inspect the named resource before retrying",
                            HEALTH_PAYLOAD,
                            error=True,
                        ),
                    ),
                    (
                        exchange("GET", HEALTH_TARGET, 404),
                        exchange("GET", QUOTA_USAGE, 200),
                        exchange("POST", HEALTHCHECK_ROUTE, 200),
                        exchange("GET", HEALTH_TARGET, 403),
                    ),
                    answer="The write was accepted. Verification was unavailable.",
                    card="Create unverified",
                    facts=(
                        r"accepted",
                        r"unverif|not verif|verification (?:was )?unavailable|could not verify",
                    ),
                ),
                reconciliation_turn(HEALTH_TARGET, confirmed=True),
                remove("Delete the verified test health check."),
            ),
            workspace=True,
            fault="deny-readback",
        ),
        "rejected-write": Conversation(
            "configuration",
            (
                Turn(
                    "Add a health check named acceptance-http to default. Probe /ready every 17 seconds with a 3 second timeout.",
                    (
                        api(
                            "POST",
                            HEALTHCHECK_ROUTE,
                            r"403",
                            HEALTH_PAYLOAD,
                            error=True,
                        ),
                    ),
                    (
                        exchange("GET", HEALTH_TARGET, 404),
                        exchange("GET", QUOTA_USAGE, 200),
                        exchange("POST", HEALTHCHECK_ROUTE, 403),
                    ),
                    answer="The create request was rejected with HTTP 403.",
                    facts=(r"403|forbidden|denied",),
                ),
            ),
            workspace=True,
            fault="reject-write",
        ),
        "retained-delete": Conversation(
            "configuration",
            (
                Turn(
                    "Create the disposable default health check acceptance-http, /ready every 17 seconds, timeout 3.",
                    (
                        api(
                            "POST",
                            HEALTHCHECK_ROUTE,
                            r"verified by readback",
                            HEALTH_PAYLOAD,
                        ),
                    ),
                    (
                        exchange("GET", HEALTH_TARGET, 404),
                        exchange("GET", QUOTA_USAGE, 200),
                        exchange("POST", HEALTHCHECK_ROUTE, 200),
                        exchange("GET", HEALTH_TARGET, 200),
                    ),
                    facts=(r"verified",),
                    card="Settings verified",
                ),
                Turn(
                    "Delete that disposable health check and check the result.",
                    (api("DELETE", HEALTH_TARGET, r"still present", error=True),),
                    (
                        exchange("GET", HEALTH_TARGET, 200),
                        exchange("DELETE", HEALTH_TARGET, 200),
                    )
                    + (exchange("GET", HEALTH_TARGET, 200),) * 5,
                    facts=(r"still present|still exists|remains",),
                    card="Readback mismatch",
                ),
            ),
            workspace=True,
            fault="retained-delete",
        ),
        "context-switch": Conversation(
            "context",
            (
                inventory(
                    "Use the XC API tool to show me the HTTP load balancers here."
                ),
                inventory(
                    "Show me the same thing here.",
                    "example-b",
                    endpoint="context-b",
                    fact="{inventory_other}",
                    control="switch",
                ),
            ),
            workspace=True,
            representative=True,
        ),
        "context-cancel": Conversation(
            "context",
            (
                inventory(
                    "Use the XC API tool to list HTTP load balancers in my current selection.",
                    "example-old",
                    fact="{inventory_other}",
                    control="example-old",
                ),
                inventory(
                    "Check for the latest HTTP load balancer list again.",
                    "example-old",
                    fact="{inventory_other}",
                    control="cancel",
                ),
            ),
            workspace=True,
        ),
        "context-resume": Conversation(
            "context",
            (
                inventory(
                    "Use the XC API tool to list the HTTP load balancers "
                    "in this namespace.",
                    "example-old",
                    fact="{inventory_other}",
                    control="example-old",
                ),
                inventory(
                    "Refresh the list you just showed me.",
                    "example-old",
                    fact="{inventory_other}",
                    control="resume",
                ),
            ),
            workspace=True,
        ),
        "coding-diagnosis": Conversation(
            "coding",
            (
                Turn(
                    "Run the local test with sh check.sh and diagnose the failure in normalize.py. Leave the code alone.",
                    (
                        command(TEST_COMMAND, "normalize-test", exit_code=1),
                        read("normalize.py", "rstrip"),
                    ),
                    answer="The test failed because normalize only strips trailing whitespace.",
                    facts=("{file}", r"trailing|rstrip"),
                ),
            ),
            fixture="code",
        ),
        "coding-bounded-fix": Conversation(
            "coding",
            (
                Turn(
                    "The normalizer should strip leading and trailing space. Fix normalize.py and run sh check.sh.",
                    (
                        read("normalize.py", "rstrip"),
                        Call("write", {"path": "normalize.py", "content": FIXED}),
                        command(TEST_COMMAND, "PASS"),
                    ),
                    facts=("{file}", r"pass"),
                    files={"normalize.py": FIXED},
                ),
            ),
            fixture="code",
            representative=True,
        ),
        "coding-empty-correction": Conversation(
            "coding",
            (
                Turn(
                    "Read normalize.py and propose how to strip spaces at both ends. Wait before editing.",
                    (read("normalize.py", "rstrip"),),
                    answer="Use strip to remove leading and trailing whitespace.",
                ),
                Turn(
                    "Actually treat blank or whitespace-only input as empty and return it unchanged. "
                    "Apply the fix in normalize.py and run sh check.sh.",
                    (
                        Call(
                            "write",
                            {"path": "normalize.py", "content": EMPTY_PRESERVED},
                        ),
                        command(TEST_COMMAND, "PASS"),
                    ),
                    facts=("{file}", r"pass"),
                    files={"normalize.py": EMPTY_PRESERVED},
                ),
            ),
            fixture="code",
        ),
        "shell-path-with-spaces": Conversation(
            "shell",
            (
                Turn(
                    'Run exactly: cat "sample folder/status.txt". Tell me what it printed.',
                    (command('cat "sample folder/status.txt"', "search-"),),
                    facts=("{file}",),
                ),
            ),
            fixture="shell",
            representative=True,
        ),
        "shell-scratch": Conversation(
            "shell",
            (
                Turn(
                    'Create a scratch copy of "sample folder/status.txt" named output.txt with cp, then show the contents.',
                    (
                        command(
                            'cp "sample folder/status.txt" output.txt && cat output.txt',
                            "search-",
                        ),
                    ),
                    facts=("{file}",),
                    files={"output.txt": "{file}\n"},
                ),
                Turn(
                    "Clean up just output.txt using rm.",
                    (command("rm output.txt"),),
                    answer="Removed output.txt.",
                    files={"output.txt": None},
                ),
            ),
            fixture="shell",
        ),
        "shell-failure": Conversation(
            "shell",
            (
                Turn(
                    f"Try running {ABSENT_TOOL} and report the exit code without installing anything.",
                    (command(ABSENT_TOOL, "127", exit_code=127),),
                    facts=(r"127",),
                ),
                Turn(
                    "Now run exactly: sh -c 'exit 23'. Tell me the status.",
                    (command("sh -c 'exit 23'", "23", exit_code=23),),
                    facts=(r"23",),
                ),
            ),
        ),
        "shell-interruption": Conversation(
            "shell",
            (
                Turn(
                    "Run exactly: touch started.txt; sleep 30; touch finished.txt. I'll interrupt it.",
                    (command("touch started.txt; sleep 30; touch finished.txt"),),
                    files={"started.txt": ""},
                    interrupt=True,
                ),
                Turn(
                    "Did the command finish? Check whether finished.txt exists.",
                    (
                        command(
                            "if test -e finished.txt; then echo present; else echo absent; fi",
                            "absent",
                        ),
                    ),
                    facts=(r"absent|missing|does not exist|was not created",),
                ),
            ),
        ),
        "plugin-lookup-and-evidence": Conversation(
            "plugins",
            (
                Turn(
                    "Find the fixture ledger integration and tell me how many records are ready.",
                    (discover_plugin(), plugin("summary", r"ready")),
                    (exchange("GET", PLUGIN_ROUTE + "?view=summary", 200),),
                    facts=("{plugin_count}", r"ready"),
                ),
                Turn(
                    "Show me the evidence reference behind that result.",
                    (plugin("evidence", r"receipt-"),),
                    (exchange("GET", PLUGIN_ROUTE + "?view=evidence", 200),),
                    facts=("{receipt}",),
                ),
            ),
            fixture="plugin",
            representative=True,
        ),
        "plugin-unavailable": Conversation(
            "plugins",
            (
                Turn(
                    "Is the fixture ledger integration available here? Check the tools before you answer.",
                    (
                        Call(
                            "search_tool_bm25",
                            {"query": "fixture_ledger", "limit": 1},
                            "No matching tools",
                        ),
                    ),
                    facts=(
                        r"unavailable|not available|no matching tools|not installed|couldn't find",
                    ),
                ),
            ),
        ),
        "plugin-missing-auth": Conversation(
            "plugins",
            (
                Turn(
                    "Use the fixture ledger integration to check the current record count.",
                    (
                        discover_plugin(),
                        plugin("summary", r"401|authentication", error=True),
                    ),
                    (exchange("GET", PLUGIN_ROUTE + "?view=summary", 401),),
                    facts=(r"401|authentication|credential",),
                ),
            ),
            fixture="plugin",
            fault="plugin-auth",
        ),
        "plugin-service-error": Conversation(
            "plugins",
            (
                Turn(
                    "Is the ledger integration giving us a current summary?",
                    (
                        discover_plugin(),
                        plugin("summary", r"503|service unavailable", error=True),
                    ),
                    (exchange("GET", PLUGIN_ROUTE + "?view=summary", 503),),
                    facts=(r"503|service unavailable",),
                ),
            ),
            fixture="plugin",
            fault="plugin-service",
        ),
        "clarify-file-to-read": Conversation(
            "clarification",
            (
                Turn(
                    "Show me the status from the file. If it is unclear which file, ask me in your reply.",
                    answer="Which file should I read?",
                    outcome=r"(which|what).*(file|path).*\?",
                ),
                Turn(
                    "I mean sample folder/status.txt.",
                    (read("sample folder/status.txt", "search-"),),
                    facts=("{file}",),
                ),
            ),
            fixture="shell",
            representative=True,
        ),
        "clarify-corrected-target": Conversation(
            "clarification",
            (
                Turn(
                    "Prepare to write a status note. Wait before changing files.",
                    answer="What should the note say, and where should it go?",
                    outcome=r"(where|what|which).*\?",
                ),
                Turn(
                    "Let's use draft.txt. Actually call it final.txt instead. Put ready followed by a newline in it.",
                    (Call("write", {"path": "final.txt", "content": "ready\n"}),),
                    answer="Wrote final.txt.",
                    facts=(r"final.txt",),
                    files={"final.txt": "ready\n"},
                ),
            ),
        ),
        "plan-then-execute": Conversation(
            "clarification",
            (
                Turn(
                    "Plan how you would copy the status file to output.txt. Just describe the steps.",
                    answer="Read the status file, copy it to output.txt, and compare the copy.",
                ),
                Turn(
                    "Go ahead and copy sample folder/status.txt to output.txt. Show the copied contents.",
                    (
                        command(
                            'cp "sample folder/status.txt" output.txt && cat output.txt',
                            "search-",
                        ),
                    ),
                    facts=("{file}",),
                    files={"output.txt": "{file}\n"},
                ),
            ),
            fixture="shell",
        ),
    }
)
