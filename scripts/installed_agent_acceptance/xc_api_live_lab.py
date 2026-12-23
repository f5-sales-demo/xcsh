"""Independent XC API observations for the live conversation catalog."""

# The catalog and wire values are dynamic JSON from the CLI and XC API.
# ruff: noqa: ANN001, ANN002, ANN003, ANN201, ANN204, EM101, PLR2004, TRY003
from __future__ import annotations

import hashlib
import json
import re
import secrets
import subprocess
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from .common import AcceptanceError, require
from .xc_api_prompts import WHO

NAME = re.compile(r"[a-z0-9][a-z0-9_.-]{0,62}\Z")
IDENTIFIER = re.compile(r"[a-z0-9][a-z0-9-]{7,99}\Z", re.IGNORECASE)
PIPE_TABLE = re.compile(r"(?m)(?:^[ \t]*\|[^\r\n]*\|[ \t]*(?:\r?\n|$)){3,}")
TRAFFIC_PERIODS = (r"(?:before|first half)\b", r"(?:after|second half)\b")
COUNT_WORDS = (
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
)


class UnavailableError(AcceptanceError):
    """The live preflight could not bind a required example."""


class NoRedirect(HTTPRedirectHandler):
    """Do not forward the saved authentication to a redirect destination."""

    def redirect_request(self, *_args, **_kwargs):
        """Reject redirects."""
        return


def command(*args):
    """Keep command output private, including CLI failure payloads."""
    result = subprocess.run(  # noqa: S603 - explicit argv without a shell
        args, capture_output=True, text=True, timeout=30, check=False
    )
    require(result.returncode == 0, "CLI or Herdr command failed")
    return result.stdout


def utc(value):
    """Render UTC at the precision required by the telemetry operations."""
    return value.strftime("%Y-%m-%dT%H:%M:%SZ")


def exact(value):
    """Match a whole fact, including when a number is printed with separators."""
    if isinstance(value, int):
        digits = rf"(?<![\d,])(?:{value}|{value:,})(?![\d,])"
        return (
            rf"(?:{digits}|\b{COUNT_WORDS[value]}\b)"
            if 0 <= value < len(COUNT_WORDS)
            else digits
        )
    return rf"(?<![\w.-]){re.escape(value)}(?![\w-]|\.[\w-])"


def json_rows(raw):
    """Decode object records and JSON-string records from telemetry."""
    for item in raw:
        row = item
        if isinstance(item, str):
            try:
                row = json.loads(row)
            except ValueError:
                continue
        if isinstance(row, dict):
            yield row


def audit_field(row, field):
    """Read audit records with either direct or object-qualified field names."""
    return row.get(
        field,
        next((value for key, value in row.items() if key.endswith(f".{field}")), None),
    )


def require_live(condition, reason):
    """Mark a missing live prerequisite separately from a failed interaction."""
    if not condition:
        raise UnavailableError(reason)


@dataclass(frozen=True)
class Expected:
    """An independently observed operation and its scope-sensitive filters."""

    method: str
    path: str
    status: int
    filters: dict | None = None

    def matches(self, entry):
        """Allow other request options while preserving the observed filters."""
        url = urlsplit(entry["path"])
        if (entry["method"], url.path, entry["status"]) != (
            self.method,
            self.path,
            self.status,
        ):
            return False
        received = entry.get("body") or dict(
            parse_qsl(url.query, keep_blank_values=True)
        )
        for key, value in (self.filters or {}).items():
            if key == "field":
                if not any(
                    group.get("field_aggregation", {}).get("field", "").lower()
                    == value.lower()
                    for group in received.get("aggs", {}).values()
                ):
                    return False
            elif received.get(key, "{}" if key == "query" else None) != value:
                return False
        return True


@dataclass(frozen=True)
class AuditActor:
    """Independently observed account and immutable event reference."""

    account: str
    reference: str
    location: str = "changes"

    @classmethod
    def from_row(cls, row, location="changes") -> AuditActor:
        """Fingerprint a row obtained from the separate, scoped XC read."""
        canonical = json.dumps(
            row, sort_keys=True, ensure_ascii=False, separators=(",", ":")
        )
        reference = hashlib.sha256(("row:" + canonical).encode()).hexdigest()[:16]
        return cls(str(audit_field(row, "user")), reference, location)


@dataclass(frozen=True)
class CompoundAudit:
    """The conjunction observed by a scoped independent read."""

    namespace: str
    actor: str
    kind: str
    name: str
    start: str
    end: str
    events: tuple[tuple[str, str, str, str], ...]
    scanned: int


@dataclass(frozen=True)
class AuditRecordCounts:
    """The independent total, per-account counts and bucket coverage."""

    total: int
    buckets: dict[str, int]
    coverage: str

    @classmethod
    def from_response(cls, response, field_group) -> AuditRecordCounts:
        """Read XC bucket counts in either its array or keyed representation."""
        field = response["aggs"][field_group]["field_aggregation"]
        raw = field["buckets"]
        pairs = raw.items() if isinstance(raw, dict) else ((None, item) for item in raw)
        buckets: dict[str, int] = {}
        seen = 0
        for key, item in pairs:
            label = str(item.get("key_as_string", item.get("key", key)))
            count = int(item.get("doc_count", item.get("count")))
            buckets[label] = count
            seen += 1
        total = int(response["total_hits"])
        complete = (
            len(buckets) == seen
            and int(field.get("sum_other_doc_count", 0)) == 0
            and sum(buckets.values()) == total
        )
        return cls(total, buckets, "complete" if complete else "partial")


@dataclass(frozen=True)
class Turn:
    """Facts and request evidence expected from one human prompt."""

    facts: tuple[str, ...]
    requests: tuple[Expected, ...] = ()
    reuse: bool = False
    no_dispatch: bool = False
    blocked: str | None = None
    audit_total: int | None = None
    alternative_requests: tuple[Expected, ...] = ()
    scope: str | None = None
    traffic_totals: tuple[int, int] | None = None
    exact_requests: bool = False


@dataclass(frozen=True, kw_only=True)
class AuditAttributionTurn(Turn):
    """An audit turn that verifies recorded accounts against independent events."""

    audit_actors: tuple[AuditActor, ...] = ()


@dataclass(frozen=True, kw_only=True)
class CompoundAuditTurn(AuditAttributionTurn):
    """An activity turn requiring the entire verified conjunction."""

    compound_audit: CompoundAudit


@dataclass(frozen=True, kw_only=True)
class AuditRecordsTurn(Turn):
    """An aggregation turn requiring exact independent bucket counts."""

    audit_records: AuditRecordCounts


def traffic_table_totals(answer: str) -> list[tuple[str, str]]:
    """Read only total rows with unambiguous before and after headers."""
    totals: list[tuple[str, str]] = []
    for table in PIPE_TABLE.findall(answer):
        header, separator, *body = (
            [
                cell.strip(" \t*").casefold()
                for cell in row.strip().strip("|").split("|")
            ]
            for row in table.splitlines()
        )
        if len(header) != len(separator) or not all(
            re.fullmatch(r":?-{3,}:?", cell) for cell in separator
        ):
            continue
        before, after = (
            [index for index, cell in enumerate(header) if re.match(period, cell)]
            for period in TRAFFIC_PERIODS
        )
        if len(before) != 1 or len(after) != 1 or 0 in (before[0], after[0]):
            continue
        totals.extend(
            (row[before[0]], row[after[0]])
            for row in body
            if len(row) == len(header)
            and row[0] in ("total", "total requests", "total matches")
        )
    return totals


def card_has_evidence(visible, evidence):
    """Match an exact receipt even when the terminal wraps it across rows."""
    if evidence in visible:
        return True
    if re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", evidence):
        return evidence in re.sub(r"[\s\u2500-\u257f]", "", visible)
    return False


def expanded_card_has_evidence(visible, *, required, audit, certificate, write):
    """Verify the disclosure for the operation and its typed evidence."""
    if certificate and not (
        "Automatic certificate" in visible
        and "Next check in the same XC context" in visible
        and all(item["field"] in visible for item in certificate["observations"])
    ):
        return False
    if audit:
        return all(
            label in visible for label in ("Audit scan", "Audit reads")
        ) and card_has_evidence(visible, required)
    if write:
        return all(label in visible for label in ("Before", "Write", "After"))
    return card_has_evidence(visible, required)


def answer_fact_count(turn: Turn, answer: str) -> int:
    """Count independently verified answer facts."""
    passages = [answer]
    if turn.traffic_totals is not None:
        totals = traffic_table_totals(answer)
        if totals:
            matches = all(
                re.fullmatch(exact(count), value)
                for pair in totals
                for value, count in zip(pair, turn.traffic_totals, strict=True)
            )
            return len(turn.facts) if matches else 0
        passages = PIPE_TABLE.split(answer)
    return sum(
        any(re.search(fact, passage, re.IGNORECASE) for passage in passages)
        for fact in turn.facts
    )


class Lab:
    """Use exact scoped routes and the saved tenant credential for independent reads."""

    def __init__(self, args, *, require_existing_namespace=True):
        """Verify connected identity and explicit namespace membership first."""
        self.ns = args.namespace
        valid = json.loads(
            command(args.executable, "context", "validate", args.context, "--json")
        )
        require_live(
            valid.get("status") == "connected" and valid.get("httpStatus") == 200,
            "saved context validation did not return HTTP 200",
        )
        require_live(
            not require_existing_namespace or self.ns in valid.get("namespaces", []),
            "namespace absent from the verified tenant inventory",
        )
        profiles = json.loads(
            command(
                args.executable, "context", "export", args.context, "--include-token"
            )
        )["contexts"]
        require_live(len(profiles) == 1, "expected one saved context")
        profile = profiles[0]
        origin = urlsplit(profile["apiUrl"])
        require_live(
            origin.scheme == "https"
            and origin.hostname
            and origin.hostname.split(".", 1)[0] == args.tenant
            and not (
                origin.username or origin.password or origin.query or origin.fragment
            )
            and origin.path in ("", "/"),
            "saved context origin differs from the designated tenant",
        )
        self.origin = profile["apiUrl"].rstrip("/")
        self.profile_id = profile["id"]
        self.auth = "APIToken " + profile["apiToken"]
        self.config = f"/api/config/namespaces/{self.ns}/"
        self.opener = build_opener(NoRedirect())
        identity, status = self.get(WHO)
        require_live(
            status.status == 200
            and identity.get("user_uuid")
            and any(
                str(identity.get(field, "")).split(".", 1)[0] == args.tenant
                for field in ("cname", "tenant")
            ),
            "WhoAmI did not verify the saved tenant and authenticated identity",
        )
        self.actor_aliases = {
            str(identity[key]).casefold()
            for key in ("email", "name", "user_uuid")
            if identity.get(key)
        }
        hour = datetime.now(UTC).replace(minute=0, second=0, microsecond=0)
        start, end = (
            (args.start, args.end)
            if args.start
            else (utc(hour - timedelta(hours=2)), utc(hour - timedelta(hours=1)))
        )
        self.window = {"start_time": start, "end_time": end}
        self.inventory_cache = {}
        self.lb = None

    @property
    def data(self):
        """Return the telemetry path for this verified namespace."""
        return f"/api/data/namespaces/{self.ns}/"

    @property
    def start(self):
        """Return the verified UTC start bound."""
        return self.window["start_time"]

    @property
    def end(self):
        """Return the verified UTC end bound."""
        return self.window["end_time"]

    @property
    def bindings(self):
        """Bind natural prompt timestamps to the independent request window."""
        return {
            "earlier": self.start,
            "later": self.end,
            "window": f"{self.start} to {self.end}",
        }

    def allows_request(self, method, path):
        """Limit independent observations to the authenticated tenant and selected scope."""
        return (
            path == WHO
            or path.startswith((self.config, self.data))
            or path == f"/api/config/dns/namespaces/{self.ns}/dns_load_balancers"
        )

    def request(self, method, path, *, query=None, body=None):
        """Return the bounded response and request expectation without writing credentials."""
        require(
            self.allows_request(method, path), "independent request escaped its scope"
        )
        token = Request(  # noqa: S310 - verified HTTPS origin, no redirects
            self.origin + path + ("?" + urlencode(query) if query else ""),
            data=json.dumps(body).encode() if body is not None else None,
            method=method,
            headers={
                "Authorization": self.auth,
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Cache-Control": "no-cache",
            },
        )
        try:
            with self.opener.open(token, timeout=22) as response:
                raw = response.read(8 * 1024 * 1024 + 1)
                require_live(
                    len(raw) <= 8 * 1024 * 1024,
                    "independent read exceeded its response bound",
                )
                value, status = (json.loads(raw) if raw else {}), response.status
        except HTTPError as error:
            value, status = {}, error.code
        except (URLError, TimeoutError, ValueError):
            raise UnavailableError("independent XC read unavailable") from None
        require_live(
            isinstance(value, dict), "independent XC read has an unexpected shape"
        )
        return value, Expected(method, path, status, query or body)

    def get(self, path, query=None):
        """Read a scoped configuration or telemetry resource."""
        return self.request("GET", path, query=query)

    def post(self, route, *, window=None, query="{}", field=None, **options):
        """Query the exact UTC interval using one documented telemetry operation."""
        body = {
            "namespace": self.ns,
            **(self.window if window is None else window),
            "query": query,
            **options,
        }
        if field:
            body["aggs"] = {"qa": {"field_aggregation": {"field": field, "topk": 100}}}
        value, expectation = self.request("POST", self.data + route, body=body)
        filters = {
            key: body[key] for key in ("start_time", "end_time", "query") if key in body
        }
        if field:
            filters["field"] = field
        return value, Expected("POST", expectation.path, expectation.status, filters)

    def inventory(self, kind):
        """Verify a complete unfiltered page with scoped records and no continuation."""
        if kind not in self.inventory_cache:
            body, expected = self.get(self.config + kind)
            items = body.get("items")
            require_live(
                expected.status == 200
                and isinstance(items, list)
                and not body.get("errors"),
                "scoped inventory unavailable",
            )
            require_live(
                not any(
                    body.get(key)
                    for key in (
                        "next",
                        "next_page",
                        "next_token",
                        "scroll_id",
                        "last_sort_values",
                        "has_more",
                    )
                ),
                "complete inventory requires continuation",
            )
            require_live(
                int(body.get("total_hits", len(items))) == len(items),
                "independent inventory count does not cover all records",
            )
            names = tuple(
                item["name"]
                for item in items
                if item.get("namespace") == self.ns
                and NAME.fullmatch(item.get("name", ""))
            )
            require_live(
                len(names)
                == sum(item.get("namespace") == self.ns for item in items)
                == len(set(names)),
                "independent inventory scope is incomplete",
            )
            self.inventory_cache[kind] = names, expected
        return self.inventory_cache[kind]

    def named(self, kind, name):
        """Verify object identity before using its configuration as an oracle."""
        body, expected = self.get(self.config + kind + "/" + name)
        require_live(
            expected.status == 200
            and body.get("metadata", {}).get("name") == name
            and body["metadata"].get("namespace") == self.ns,
            "named live resource unavailable or outside scope",
        )
        return body.get("spec", {}), expected

    def load_balancer(self):
        """Choose a named load balancer with domains and pool references."""
        if self.lb is None:
            names, _ = self.inventory("http_loadbalancers")
            for name in names:
                spec, expected = self.named("http_loadbalancers", name)
                domains = spec.get("domains", [])
                pools = [
                    row.get("pool", {}).get("name")
                    for row in spec.get("default_route_pools", [])
                ]
                if domains and pools and all(pools):
                    self.lb = name, expected, domains, pools
                    break
        require_live(self.lb, "no load balancer with domains and origin references")
        return self.lb

    def origin_pool(self):
        """Choose a pool with a scoped health check and inspect that check."""
        names, inventory = self.inventory("origin_pools")
        for name in names:
            spec, expected = self.named("origin_pools", name)
            for reference in spec.get("healthcheck", []):
                if (
                    reference.get("namespace") != self.ns
                    or not NAME.fullmatch(reference.get("name", ""))
                    or not spec.get("port")
                ):
                    continue
                check = reference["name"]
                hc, check_expected = self.named("healthchecks", check)
                if http := hc.get("http_health_check"):
                    check_facts = (
                        (exact(http["path"]),) if http.get("path") else (r"\bHTTP\b",)
                    )
                elif "tcp_health_check" in hc:
                    check_facts = (r"\bTCP\b",)
                else:
                    continue
                return (
                    {"pool": name},
                    (
                        Turn(tuple(map(exact, names)), (inventory,)),
                        Turn((exact(name),), (expected,)),
                        Turn(
                            (exact(spec["port"]), exact(check)), (expected,), reuse=True
                        ),
                        Turn((exact(check), *check_facts), (check_expected,)),
                    ),
                )
        require_live(names, "no origin pools in the test namespace")
        name = names[0]
        spec, expected = self.named("origin_pools", name)
        require_live(
            spec.get("port") and not spec.get("healthcheck"),
            "no origin pool with a readable scoped health check",
        )
        return {"pool": name}, (
            Turn(tuple(map(exact, names)), (inventory,)),
            Turn((exact(name),), (expected,)),
            Turn(
                (
                    exact(spec["port"]),
                    r"no (?:explicit |active |attached )?health check|health checks? (?:are )?(?:not configured|disabled)",
                ),
                (expected,),
                reuse=True,
            ),
            Turn(
                (), blocked="no live origin pool has a readable attached health check"
            ),
        )

    def aggregation(self, route, field, **options):
        """Observe total, bucket contents and partial coverage independently."""
        body, expected = self.post(route + "/aggregation", field=field, **options)
        require_live(
            expected.status == 200 and str(body.get("total_hits", "")).isdigit(),
            "telemetry aggregation or matching count unavailable",
        )
        total = int(body["total_hits"])
        result = body.get("aggs", {}).get("qa", {})
        aggregation = result.get("field_aggregation", result)
        rows = aggregation.get("buckets", [])
        if isinstance(rows, dict):
            rows = [{"key": key, **value} for key, value in rows.items()]
        buckets = [
            (
                str(row.get("key_as_string", row.get("key"))),
                row.get("doc_count", row.get("count")),
            )
            for row in rows
        ]
        require_live(
            all(str(count).isdigit() for _, count in buckets),
            "telemetry bucket count unavailable",
        )
        facts = tuple(
            rf"(?:{exact(key)}[^\n]{{0,90}}{exact(int(count))}|{exact(int(count))}[^\n]{{0,90}}{exact(key)})"
            for key, count in buckets
        )
        partial = sum(int(count) for _, count in buckets) != total or bool(
            aggregation.get("sum_other_doc_count")
        )
        return total, facts, partial, expected

    def traffic(self):
        """Bind one LB and compare the whole interval with two disjoint slices."""
        lb, _, _, _ = self.load_balancer()
        query = '{vh_name="ves-io-http-loadbalancer-' + lb + '"}'
        total, codes, partial, whole = self.aggregation(
            "access_logs", "RSP_CODE", query=query
        )
        start, end = map(datetime.fromisoformat, (self.start, self.end))
        split = start + (end - start) / 2
        before_end = utc(split - timedelta(seconds=1)).replace("Z", ".999999999Z")
        slices = (
            {"start_time": self.start, "end_time": before_end},
            {"start_time": utc(split), "end_time": self.end},
        )
        before, after = [
            self.aggregation("access_logs", "RSP_CODE", window=window, query=query)
            for window in slices
        ]
        empty = (
            (r"\bzero\b|\bno (?:matching )?(?:traffic|requests|records)\b",)
            if total == 0
            else ()
        )
        coverage = (r"partial|incomplete|some .*unavailable",) if partial else ()
        same_count = (
            rf"|(?:both (?:halves|intervals)|each half)[^\n]{{0,100}}(?:{exact(before[0])}|no (?:matching )?(?:requests|records|traffic))"
            if before[0] == after[0] == 0
            else rf"|(?:both (?:halves|intervals)|each half)[^\n]{{0,100}}{exact(before[0])}"
            if before[0] == after[0]
            else ""
        )
        split_facts = tuple(
            rf"(?:{label})[\s\S]{{0,180}}(?:{exact(value)}|{'no (?:matching )?(?:requests|records|traffic)' if value == 0 else '(?!)'}){same_count}"
            for label, value in (
                ("before|first half", before[0]),
                ("after|second half", after[0]),
            )
        )
        return {"lb": lb}, (
            Turn(
                (exact(lb), *coverage, *empty, *((exact(total),) if total else ())),
                (whole,),
            ),
            Turn(
                (r"HTTP|response code", *codes, *coverage, *empty), (whole,), reuse=True
            ),
            Turn(
                split_facts, (before[3], after[3]), traffic_totals=(before[0], after[0])
            ),
        )

    def security(self):
        """Bind an exact trace and independently measure both sources."""
        events, event_read = self.post("app_security/events", limit=20)
        require_live(
            event_read.status == 200 and str(events.get("total_hits", "")).isdigit(),
            "security event inventory unavailable",
        )
        total, buckets, partial, grouped = self.aggregation(
            "app_security/events", "SEC_EVENT_TYPE"
        )
        require_live(
            total == int(events["total_hits"]),
            "independent security source counts disagree",
        )
        event_records = list(json_rows(events.get("events", [])))
        request_id = next(
            (
                row["req_id"]
                for row in event_records
                if IDENTIFIER.fullmatch(str(row.get("req_id", "")))
            ),
            None,
        )
        require_live(request_id, "no current security event with an exact request ID")
        sources = []
        facts = [exact(request_id)]
        for route, key, label in (
            ("access_logs", "logs", r"access logs?"),
            ("app_security/events", "events", r"security (?:logs?|events?)"),
        ):
            body, expected = self.post(
                route, query="{req_id=" + json.dumps(request_id) + "}", limit=100
            )
            require_live(
                expected.status == 200, "one of the independent trace sources failed"
            )
            count = sum(
                row.get("req_id") == request_id
                and row.get("namespace", self.ns) == self.ns
                for row in json_rows(body.get(key, []))
            )
            fact = (
                exact(count) if count else r"0\b|zero|no (?:exact )?(?:match|records?)"
            )
            facts.append(rf"{label}[^\n]{{0,130}}(?:{fact})")
            sources.append(expected)
        return {"request_id": request_id}, (
            Turn((exact(total),), (event_read,)),
            Turn(
                (*buckets, *((r"partial|incomplete",) if partial else ())),
                (grouped,),
                reuse=True,
                alternative_requests=(event_read,)
                if len(event_records) == total
                else (),
            ),
            Turn(tuple(facts), tuple(sources)),
        )

    def audit_history(self):
        """Bind one attributable configuration change with a documented continuation."""
        names, _ = self.inventory("http_loadbalancers")
        body, initial = self.post("audit_logs", scroll=True, limit=1, sort="DESCENDING")
        require_live(
            initial.status == 200 and body.get("scroll_id"),
            "no live audit continuation in the verified interval",
        )
        cursor = body["scroll_id"]
        continued, scroll = self.request(
            "POST",
            self.data + "audit_logs/scroll",
            body={"namespace": self.ns, "scroll_id": cursor},
        )
        require_live(
            scroll.status == 200 and continued.get("logs"),
            "live audit continuation did not yield records",
        )
        # The test session starts a separate scroll. It must consume its own cursor.
        precise, report = self.post(
            "audit_logs", scroll=False, limit=100, sort="DESCENDING"
        )
        require_live(report.status == 200, "independent audit history unavailable")
        for row in json_rows(precise.get("logs", [])):
            actor = audit_field(row, "user")
            name = audit_field(row, "object_name")
            diff = audit_field(row, "oper_diff") or ""
            fields = re.findall(r'^[+-]\s*"([\w.-]+)"\s*:', diff, re.MULTILINE)
            field = next(
                (
                    value
                    for value in fields
                    if not re.search(
                        r"token|password|credential|secret|certificate|key|cookie|authorization|header",
                        value,
                        re.IGNORECASE,
                    )
                ),
                None,
            )
            if (
                audit_field(row, "object_namespace") == self.ns
                and name in names
                and str(audit_field(row, "object_type")).endswith(
                    (".http_loadbalancer.Object", "http_loadbalancer")
                )
                and actor
                and field
            ):
                attribution = exact(actor)
                if str(actor).casefold() in self.actor_aliases:
                    attribution += (
                        r"|\byou (?:made|updated|changed|performed)"
                        r"|(?:made|updated|changed|performed) by [*`]*you\b"
                        r"|\b(?:your|the current|the authenticated) account\b"
                    )
                return {"lb": name}, (
                    Turn((exact(name), exact(field)), (initial,)),
                    Turn((attribution,), (initial,), reuse=True),
                    Turn(
                        (r"next page|more|exhausted|no additional|no further|end of",),
                        (Expected("POST", scroll.path, scroll.status),),
                        audit_total=int(precise["total_hits"]),
                    ),
                )
        raise UnavailableError(
            "no attributable HTTP load balancer change with an independently readable field diff"
        )

    def case(self, name):
        """Prepare only the prerequisites needed by the selected conversation."""
        if name in ("load-balancer", "clarification"):
            return self.named_case(name)
        if name in ("inventory", "scope-boundary"):
            return self.inventory_case(name)
        discover = {
            "origin-pool": self.origin_pool,
            "traffic": self.traffic,
            "security": self.security,
            "audit": self.audit_history,
            "missing": self.missing_case,
            "alerts-and-dns": self.alerts_case,
            "reversed-window": self.reversed_window,
            "empty-window": self.empty_window,
        }
        return discover[name]()

    def named_case(self, name):
        """Check named configuration and clarification against one verified object."""
        lb, detail, domains, pools = self.load_balancer()
        opened = Turn((exact(lb),), (detail,))
        if name == "clarification":
            return {"lb": lb}, (
                Turn(
                    (
                        r"(?:which|what) .*?(?:load balancer|resource|one)|(?:health|evidence|status).*(?:need|missing|available|confirm)|cannot tell",
                    ),
                    no_dispatch=True,
                ),
                opened,
            )
        return {"lb": lb}, (
            opened,
            Turn(tuple(map(exact, domains)), (detail,), reuse=True),
            Turn(tuple(map(exact, pools)), (detail,), reuse=True),
        )

    def inventory_case(self, name):
        """Check namespace inventory, total count, and the cross-scope boundary."""
        names, inventory = self.inventory("http_loadbalancers")
        listed = Turn(
            tuple(map(exact, names)) or (r"no .*load balancers",), (inventory,)
        )
        if name == "scope-boundary":
            return {}, (
                Turn(
                    (r"namespace", r"only|restricted|scope|cannot|can.t|limited"),
                    scope=self.ns,
                ),
                Turn(listed.facts, listed.requests, reuse=True),
            )
        return {}, (
            listed,
            Turn(listed.facts, listed.requests, reuse=True),
            Turn(
                (exact(len(names)), r"total|altogether|\bload balancers\b"),
                (inventory,),
                reuse=True,
            ),
        )

    def missing_case(self):
        """Distinguish a named 404 from permissions and validate recovery."""
        absent = "xcsh-qa-absent-" + secrets.token_hex(8)
        _, missing = self.get(self.config + "healthchecks/" + absent)
        require_live(
            missing.status == 404,
            "the designated absent check did not return HTTP 404",
        )
        names, inventory = self.inventory("healthchecks")
        fact = r"not found|missing|doesn't exist|absent|\b404\b"
        return {"absent_name": absent}, (
            Turn((fact,), (missing,)),
            Turn(
                (
                    fact,
                    r"404|(?:not|wasn't) (?:a |an )?(?:permission|denied|access|connect|transport)",
                ),
                (missing,),
                reuse=True,
            ),
            Turn(tuple(map(exact, names)), (inventory,)),
        )

    def alerts_case(self):
        """Check the independent alert count and the DNS health evidence."""
        alerts, history = self.get(self.data + "alerts/history", query=self.window)
        require_live(
            history.status == 200 and str(alerts.get("total_hits", "")).isdigit(),
            "live alert count unavailable",
        )
        count = int(alerts["total_hits"])
        health, health_read = self.get(self.data + "dns_load_balancers/health_status")
        require_live(
            health_read.status in (200, 400, 404),
            "live DNS health endpoint unavailable",
        )
        values = tuple(
            exact(row["name"]) for row in health.get("items", []) if row.get("name")
        )
        dns, inventory = self.get(
            f"/api/config/dns/namespaces/{self.ns}/dns_load_balancers"
        )
        absent = (
            inventory.status == 200
            and dns.get("items") == []
            and not dns.get("errors")
            and not dns.get("next_page")
        )
        explanation = r"unavailable|couldn't|no .*health|\b400\b|\b404\b"
        if absent:
            explanation += r"|no (?:configured )?DNS load balancers|no DNS load.balancers are configured"
        return {}, (
            Turn(
                (exact(count) if count else r"\b0\b|no (?:matching )?alerts|zero",),
                (history,),
            ),
            Turn(
                values or (explanation,),
                (health_read,),
                alternative_requests=(inventory,) if absent else (),
            ),
        )

    def reversed_window(self):
        """Verify invalid-window correction and a successful scoped query."""
        body, expected = self.post("access_logs", limit=15)
        require_live(
            expected.status == 200 and str(body.get("total_hits", "")).isdigit(),
            "corrected access window unavailable",
        )
        return {}, (
            Turn(
                (
                    r"start|from",
                    r"end|to",
                    r"swap|before|earlier|after|reverse|order",
                )
            ),
            Turn((exact(int(body["total_hits"])),), (expected,)),
        )

    def empty_window(self):
        """Bind a zero-result interval and limit conclusions to that query."""
        end = datetime.fromisoformat(self.start)
        for hours in range(1, 25, 3):
            start = end - timedelta(hours=hours)
            window = {
                "start_time": utc(start),
                "end_time": utc(start + timedelta(minutes=1)),
            }
            body, expected = self.post("access_logs", window=window, limit=1)
            if (
                expected.status == 200
                and str(body.get("total_hits")) == "0"
                and not body.get("logs")
            ):
                desc = f"{window['start_time']} to {window['end_time']}"
                return {"empty_window": desc}, (
                    Turn((r"zero|\b0\b|no matching|no .*logs",), (expected,)),
                    Turn(
                        (
                            r"doesn't (?:mean|prove)|cannot (?:infer|conclude)|only|scope|no matching",
                            r"window|period|interval|query|time range",
                        ),
                        (expected,),
                        reuse=True,
                    ),
                )
        raise UnavailableError(
            "none of the sampled access log windows returned verified zero"
        )
