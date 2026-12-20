"""Exercise the installed XC API conversation catalog in a managed Herdr pane."""

# The catalog and wire values are dynamic JSON from the CLI and XC API.
# ruff: noqa: ANN001, ANN002, ANN003, ANN201, ANN202, ANN204, EM101, PLR2004, TRY003
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import platform
import re
import secrets
import shlex
import shutil
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from .common import AcceptanceError, require, text_content, write_json
from .xc_api_prompts import LIVE_CONVERSATIONS, WHO

NAME = re.compile(r"[a-z0-9][a-z0-9_.-]{0,62}\Z")
IDENTIFIER = re.compile(r"[a-z0-9][a-z0-9-]{7,99}\Z", re.IGNORECASE)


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


def herdr(*args):
    """Target only the existing, explicitly bound Herdr server."""
    return command("herdr", *args)


def wait(predicate, seconds, reason):
    """Wait for an observable result within one stage."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if result := predicate():
            return result
        time.sleep(0.2)
    raise AcceptanceError(reason)


def utc(value):
    """Render UTC at the precision required by the telemetry operations."""
    return value.strftime("%Y-%m-%dT%H:%M:%SZ")


def exact(value):
    """Match a whole fact, including when a number is printed with separators."""
    if isinstance(value, int):
        return rf"(?<![\d,])(?:{value}|{value:,})(?![\d,])"
    return rf"(?<![\w.-]){re.escape(value)}(?![\w.-])"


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
class Turn:
    """Facts and request evidence expected from one human prompt."""

    facts: tuple[str, ...]
    requests: tuple[Expected, ...] = ()
    reuse: bool = False
    no_dispatch: bool = False
    blocked: str | None = None


class Lab:
    """Use exact scoped routes and the saved tenant credential for independent reads."""

    def __init__(self, args):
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
            self.ns in valid.get("namespaces", []),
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
        self.data = f"/api/data/namespaces/{self.ns}/"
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
        hour = datetime.now(UTC).replace(minute=0, second=0, microsecond=0)
        self.start, self.end = (
            (args.start, args.end)
            if args.start
            else (utc(hour - timedelta(hours=2)), utc(hour - timedelta(hours=1)))
        )
        self.window = {"start_time": self.start, "end_time": self.end}
        self.bindings = {
            "earlier": self.start,
            "later": self.end,
            "window": f"{self.start} to {self.end}",
        }
        self.inventory_cache = {}
        self.lb = None
        self.audit = None

    def request(self, method, path, *, query=None, body=None):
        """Return the bounded response and request expectation without writing credentials."""
        require(
            path == WHO
            or path.startswith((self.config, self.data))
            or path == f"/api/config/dns/namespaces/{self.ns}/dns_load_balancers",
            "independent read escaped its scope",
        )
        token = Request(  # noqa: S310 - verified HTTPS origin, no redirects
            self.origin + path + ("?" + urlencode(query) if query else ""),
            data=json.dumps(body).encode() if body is not None else None,
            method=method,
            headers={
                "Authorization": self.auth,
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
        )
        try:
            with self.opener.open(token, timeout=22) as response:
                raw = response.read(8 * 1024 * 1024 + 1)
                require_live(
                    len(raw) <= 8 * 1024 * 1024,
                    "independent read exceeded its response bound",
                )
                value, status = json.loads(raw), response.status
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
            rf"{exact(key)}[^\n]{{0,90}}{exact(int(count))}" for key, count in buckets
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
        split_facts = tuple(
            rf"(?:{label})[\s\S]{{0,180}}(?:{exact(value)}|{'zero|no requests' if value == 0 else '(?!)'})"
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
            Turn(split_facts, (before[3], after[3])),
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
        request_id = next(
            (
                row["req_id"]
                for row in json_rows(events.get("events", []))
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
                (*buckets, *((r"partial|incomplete",) if partial else ())), (grouped,)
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
            actor = row.get("user")
            diff = row.get("oper_diff") or ""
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
                row.get("object_namespace") == self.ns
                and row.get("object_name") in names
                and str(row.get("object_type", "")).endswith(
                    (".http_loadbalancer.Object", "http_loadbalancer")
                )
                and actor
                and field
            ):
                return {"lb": row["object_name"]}, (
                    Turn((exact(row["object_name"]), exact(field)), (initial,)),
                    Turn((exact(actor),), (initial,), reuse=True),
                    Turn(
                        (r"next page|more|exhausted|no additional|no further|end of",),
                        (Expected("POST", scroll.path, scroll.status),),
                    ),
                )
        raise UnavailableError(
            "no attributable HTTP load balancer change with an independently readable field diff"
        )

    def case(self, name):  # noqa: PLR0911 - one outcome per catalog entry
        """Prepare only the prerequisites needed by the selected conversation."""
        if name == "origin-pool":
            return self.origin_pool()
        if name == "traffic":
            return self.traffic()
        if name == "security":
            return self.security()
        if name == "audit":
            return self.audit_history()
        if name in ("load-balancer", "clarification"):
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
        if name in ("inventory", "scope-boundary"):
            names, inventory = self.inventory("http_loadbalancers")
            listed = Turn(
                tuple(map(exact, names)) or (r"no .*load balancers",), (inventory,)
            )
            if name == "scope-boundary":
                return {}, (
                    Turn(
                        (r"namespace", r"only|restricted|scope|cannot|can.t|limited"),
                        no_dispatch=True,
                    ),
                    listed,
                )
            return {}, (
                listed,
                listed,
                Turn(
                    (exact(len(names)), r"total|altogether|\bload balancers\b"),
                    (inventory,),
                    reuse=True,
                ),
            )
        if name == "missing":
            absent = "xcsh-qa-absent-" + secrets.token_hex(8)
            _, missing = self.get(self.config + "healthchecks/" + absent)
            require_live(
                missing.status == 404,
                "the designated absent check did not return HTTP 404",
            )
            names, inventory = self.inventory("healthchecks")
            fact = r"not found|missing|doesn.t exist|absent|\b404\b"
            return {"absent_name": absent}, (
                Turn((fact,), (missing,)),
                Turn(
                    (
                        fact,
                        r"404|(?:not|wasn.t) (?:a |an )?(?:permission|denied|access|connect|transport)",
                    ),
                    (missing,),
                    reuse=True,
                ),
                Turn(tuple(map(exact, names)), (inventory,)),
            )
        if name == "alerts-and-dns":
            alerts, history = self.get(self.data + "alerts/history", query=self.window)
            require_live(
                history.status == 200 and str(alerts.get("total_hits", "")).isdigit(),
                "live alert count unavailable",
            )
            count = int(alerts["total_hits"])
            health, health_read = self.get(
                self.data + "dns_load_balancers/health_status"
            )
            require_live(
                health_read.status in (200, 400, 404),
                "live DNS health endpoint unavailable",
            )
            values = tuple(
                exact(row["name"]) for row in health.get("items", []) if row.get("name")
            )
            return {}, (
                Turn(
                    (exact(count) if count else r"\b0\b|no (?:matching )?alerts|zero",),
                    (history,),
                ),
                Turn(
                    values or (r"unavailable|couldn.t|no .*health|\b400\b|\b404\b",),
                    (health_read,),
                ),
            )
        if name == "reversed-window":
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
        if name == "empty-window":
            # Probe a handful of historical intervals, keeping the first verified zero.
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
                                r"doesn.t (?:mean|prove)|cannot (?:infer|conclude)|only|scope|no matching",
                                r"window|period|interval|query|time range",
                            ),
                            (expected,),
                            reuse=True,
                        ),
                    )
            raise UnavailableError(
                "none of the sampled access log windows returned verified zero"
            )
        raise ValueError("unknown live conversation")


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
        selected = next(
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


def settled_entries(pane, journal, offset, submitted):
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
    return entries if state in ("idle", "done") else None


def screen(pane):
    """Read the rendered viewport without emitting tenant text to the caller."""
    raw = herdr(
        "pane", "read", pane, "--source", "visible", "--format", "text", "--raw"
    )
    return re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", raw)


def compact(text):
    """Normalize visual wrapping and Markdown punctuation for answer checks."""
    return re.sub(r"\s+", " ", re.sub(r"[`*_]", "", text)).strip().lower()


def check_cards(pane, results, cursors):
    """Toggle each new per-tool card from the newest card, inspecting its evidence."""
    for index, result in enumerate(reversed(results)):
        detail = result.get("details") or {}
        before = screen(pane)
        if index == 0:
            herdr("pane", "send-keys", pane, "ctrl+o")
        else:
            herdr("pane", "send-keys", pane, "shift+tab")
            collapsed = wait(
                lambda: screen(pane) if "▸" in screen(pane) else None,
                5,
                "collapsed XC card not visible",
            )
            require(
                all(cursor not in collapsed for cursor in cursors),
                "collapsed card exposed a cursor",
            )
            herdr("pane", "send-keys", pane, "enter")
        opened = wait(
            lambda: screen(pane) if "▾" in screen(pane) else None,
            5,
            "expanded XC card not visible",
        )
        require("▸" in before or index == 0, "collapsed XC card was not painted")
        required = (
            f"HTTP {detail['status']}"
            if detail.get("status")
            else "Requested operation"
        )
        seen = opened
        for _ in range(10):
            require(
                all(cursor not in seen for cursor in cursors),
                "expanded XC card exposed a continuation value",
            )
            if required in seen or "Request evidence" in seen:
                break
            herdr("pane", "send-keys", pane, "pagedown")
            seen += screen(pane)
        else:
            raise AcceptanceError("expanded XC card omitted request evidence")
        herdr("pane", "send-keys", pane, "enter")
        closed = wait(
            lambda: (
                screen(pane)
                if "▸" in screen(pane) and "▾" not in screen(pane)
                else None
            ),
            5,
            "XC card did not return to collapsed state",
        )
        require(
            all(cursor not in closed for cursor in cursors),
            "collapsed XC card exposed a cursor",
        )
    if results:
        herdr("pane", "send-keys", pane, "esc")


def dispatch_observed(entry, results):
    """Check direct, composed and batch observations against journal metadata."""
    for message in results:
        detail = message.get("details") or {}
        sources = [
            detail,
            *(detail.get("batchOutcomes") or []),
            *((detail.get("traffic") or {}).get("sources") or []),
            *((detail.get("trace") or {}).get("sources") or []),
            *((detail.get("audit") or {}).get("pages") or []),
        ]
        for source in sources:
            if (
                entry.get("requestId")
                and source.get("requestId") == entry["requestId"]
                and source.get("status", source.get("httpStatus")) == entry["status"]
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
    calls = {
        part["id"]
        for message in messages
        if message.get("role") == "assistant"
        for part in message.get("content", [])
        if part.get("type") == "toolCall" and part.get("name") == "xcsh_api"
    }
    require(
        calls == {message["toolCallId"] for message in results},
        "XC tool calls and results did not correlate",
    )
    actual = [entry for entry in wire if not entry.get("blocked")]
    if turn.no_dispatch:
        require(
            not actual, "request dispatched on a clarification or scope-boundary turn"
        )
    for expected in turn.requests:
        pool = [*actual, *earlier] if turn.reuse else actual
        observed = next((entry for entry in pool if expected.matches(entry)), None)
        require(observed, "expected scoped API request, filters or status missing")
        if observed in actual:
            require(
                dispatch_observed(observed, results),
                "XC wire result did not correlate with the journal",
            )
        if expected.path.endswith("/audit_logs/scroll"):
            cursor = (observed.get("body") or {}).get("scroll_id")
            require(
                cursor and any(entry.get("cursor") == cursor for entry in earlier),
                "audit continuation did not use the previous scoped cursor",
            )
    tail = compact(answer).split()[-9:]
    wait(
        lambda: " ".join(tail) in compact(screen(pane)),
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
        all(cursor not in answer for cursor in cursors),
        "answer exposed a continuation value",
    )
    check_cards(pane, results, cursors)
    require(
        all(re.search(fact, answer, re.IGNORECASE) for fact in turn.facts),
        "answer disagreed with independently verified evidence",
    )
    return {
        "result": "passed",
        "checks": {
            "journal": True,
            "independentApi": True,
            "settledTui": True,
            "cardDisclosure": bool(results),
        },
        "requests": len(actual),
        "blockedBeforeDispatch": len(wire) - len(actual),
    }


def seed_gateway(agent_dir, environment, model):
    """Use the configured managed gateway and only the selected model's receipts."""
    source = Path(
        os.environ.get("PI_CODING_AGENT_DIR", str(Path.home() / ".xcsh/agent"))
    )
    provider = json.loads(
        command("yq", "-o=json", ".providers.litellm", source / "models.yml")
    )
    endpoint = urlsplit(provider["baseUrl"])
    configured = urlsplit(os.environ["LITELLM_BASE_URL"])
    require_live(
        endpoint.scheme == configured.scheme == "https"
        and endpoint.netloc == configured.netloc
        and not (
            endpoint.username
            or endpoint.password
            or endpoint.query
            or endpoint.fragment
        )
        and bool(os.environ.get("LITELLM_API_KEY")),
        "configured LiteLLM route does not match the managed gateway",
    )
    settings = {
        key: provider[key]
        for key in ("api", "baseUrl", "discovery", "modelOverrides")
        if key in provider
    }
    settings["apiKey"] = "LITELLM_API_KEY"
    write_json(agent_dir / "models.yml", {"providers": {"litellm": settings}})
    audit = source / "litellm-audit"
    qualified = False
    for candidate in audit.glob("*/*.json"):
        receipt = json.loads(candidate.read_text())
        if receipt.get("id") == model and receipt.get("status") == "agent":
            target = agent_dir / "litellm-audit" / candidate.relative_to(audit)
            target.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            shutil.copyfile(candidate, target)
            qualified = True
    require_live(
        qualified, "the managed LiteLLM model has no saved agent qualification"
    )
    environment.update(
        {
            key: value
            for key, value in os.environ.items()
            if key.startswith("LITELLM_")
            or key in ("SSL_CERT_FILE", "SSL_CERT_DIR", "HTTPS_PROXY", "NO_PROXY")
        }
    )


def run_case(args, lab, turns, prompts, root):
    """Run the conversation in a task-owned pane and tear down its journal with it."""
    os.umask(0o077)
    policy = {
        "origin": lab.origin,
        "profileId": lab.profile_id,
        "namespace": lab.ns,
        "credential": hashlib.sha256(lab.auth.encode()).hexdigest(),
    }
    write_json(root / "policy.json", policy)
    agent_dir = root / "agent"
    agent_dir.mkdir(mode=0o700)
    environment = {
        "PI_CODING_AGENT_DIR": str(agent_dir),
        "PI_CONFIG_DIR": os.path.relpath(root / "xcsh", Path.home()),
        "XCSH_LIVE_QA_POLICY": str(root / "policy.json"),
        "TMPDIR": str(root),
        "XCSH_PROTOTYPE_BUILD_ID": args.build,
    }
    seed_gateway(agent_dir, environment, args.model.split("/", 1)[1])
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
                for key, value in environment.items():
                    stream.write(f"export {key}={shlex.quote(value)}\n")
            return

    startup = [
        str(args.executable),
        "--context",
        args.context,
        "--model",
        args.model,
        "--session-dir",
        str(root / "sessions"),
        "--tools",
        "xcsh_api,read",
        "--no-extensions",
        "--no-lsp",
        "--no-mcp",
        "--no-skills",
        "--no-rules",
        "--no-memories",
        "--no-title",
    ]
    script = root / "launch.sh"
    script.write_text(
        "set -eu\n. " + shlex.quote(str(fifo)) + "\nexec " + shlex.join(startup) + "\n"
    )
    (root / ".zshrc").write_text("print -r -- 'xcsh QA shell ready'\n")
    pane = json.loads(
        herdr(
            "pane",
            "split",
            "--current",
            "--direction",
            "right",
            "--ratio",
            "0.44",
            "--cwd",
            str(root),
            "--env",
            f"ZDOTDIR={root}",
            "--no-focus",
        )
    )["result"]["pane"]["pane_id"]
    rows = []
    try:
        wait(
            lambda: "xcsh QA shell ready" in screen(pane),
            15,
            "Herdr shell did not become ready",
        )
        worker = threading.Thread(target=supply_environment, daemon=True)
        worker.start()
        herdr("pane", "run", pane, shlex.join(["/bin/sh", str(script)]))
        wait(
            (root / "ready").is_file,
            30,
            "installed XC API dispatch guard did not load",
        )
        model = args.model.split("/", 1)[1]
        wait(lambda: model in screen(pane), 35, "selected LiteLLM model is not visible")
        herdr("pane", "run", pane, f"/namespace {lab.ns}")
        wait(lambda: lab.ns in screen(pane), 20, "selected namespace is not visible")
        journal = wait(
            lambda: bound_journal(root, lab),
            20,
            "journal binding or namespace selection could not be verified",
        )
        require(
            not any(entry.get("type") == "message" for entry in read_entries(journal)),
            "conversation did not start in a fresh journal",
        )
        earlier = []
        for number, (turn, prompt) in enumerate(zip(turns, prompts, strict=True), 1):
            if turn.blocked:
                rows.append(
                    {"turn": number, "result": "blocked", "reason": turn.blocked}
                )
                continue
            wire = root / "wire"
            journal_start, wire_start = (
                len(read_entries(journal)),
                len(read_entries(wire)),
            )
            herdr("pane", "run", pane, prompt)
            try:
                entries = wait(
                    lambda offset=journal_start, submitted=prompt: settled_entries(
                        pane, journal, offset, submitted
                    ),
                    150,
                    "fresh Herdr turn did not settle",
                )
            except AcceptanceError as error:
                rows.append({"turn": number, "result": "failed", "reason": str(error)})
                break
            try:
                observed = read_entries(wire)[wire_start:]
                result = turn_result(pane, prompt, turn, entries, observed, earlier)
                earlier.extend(entry for entry in observed if not entry.get("blocked"))
                rows.append({"turn": number, **result})
            except AcceptanceError as error:
                rows.append({"turn": number, "result": "failed", "reason": str(error)})
            finally:
                herdr("pane", "send-keys", pane, "esc")
    finally:
        herdr("pane", "close", pane)
    rows.extend(
        {"turn": number, "result": "blocked", "reason": "earlier turn did not settle"}
        for number in range(len(rows) + 1, len(turns) + 1)
    )
    return rows


def main(argv):
    """Run ordered conversations and emit only sanitized acceptance evidence."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--context", default="f5-amer-ent")
    parser.add_argument("--tenant", default="f5-amer-ent")
    parser.add_argument("--namespace", default="r-mordasiewicz")
    parser.add_argument("--model", default="litellm/gpt-6.2-sol")
    parser.add_argument("--start")
    parser.add_argument("--end")
    parser.add_argument("--case", choices=LIVE_CONVERSATIONS, action="append")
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
    args.executable = args.executable.resolve(strict=True)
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
                require_live(
                    lab is not None,
                    receipt.get("blocker", "preflight did not complete"),
                )
                bindings, turns = lab.case(name)
                prompts = [
                    template.format_map(lab.bindings | bindings)
                    for template in templates
                ]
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
