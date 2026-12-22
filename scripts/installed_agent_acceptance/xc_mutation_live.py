"""Verify one installed XC API mutation per natural-language Herdr turn."""

# Wire and journal values are dynamic JSON from the installed CLI.
# ruff: noqa: ANN001, ANN201, ANN204, PLR2004
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import secrets
import tempfile
import time
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

from .common import AcceptanceError, require, text_content, write_json
from .conversation_cases import POOL_SPEC, SETTINGS
from .xc_api_live import (
    case_pane,
    check_cards,
    compact,
    herdr,
    require_reply_model,
    screen,
    submit_turn,
    turn_result,
    wait,
)
from .xc_api_live_lab import (
    Expected,
    Lab,
    Turn,
    UnavailableError,
    command,
    exact,
    utc,
)
from .xc_remediation_audit import verify_remediation_audit

QUOTA_USAGE = "/api/web/namespaces/system/quota/usage"
QUOTA_LIMITS = "/api/web/namespaces/system/quota/limits"
HEALTHCHECK = "xcsh-qa-healthcheck"


class MutationLab(Lab):
    """Own exactly one disposable namespace and one HTTP health check."""

    healthcheck: str | None = HEALTHCHECK

    def __init__(self, args, *, preserve_namespace=False):
        """Verify the saved tenant before provisioning a disposable scope."""
        self.namespace_dispatched = False
        self.description = "xcsh mutation acceptance " + args.namespace
        super().__init__(args, require_existing_namespace=preserve_namespace)

    @property
    def namespace_path(self):
        """Return the exact disposable namespace route."""
        return "/api/web/namespaces/" + self.ns

    @property
    def collection(self):
        """Return the isolated health-check collection."""
        return self.config + "healthchecks"

    @property
    def target(self):
        """Return the sole named fixture resource."""
        return self.collection + "/" + HEALTHCHECK

    def allows_request(self, method, path):
        """Admit only independent observations and owned namespace lifecycle requests."""
        return (method, path) in {
            ("POST", "/api/web/namespaces"),
            ("GET", self.namespace_path),
            ("POST", self.namespace_path + "/cascade_delete"),
            ("GET", self.target),
        } or (
            method == "GET"
            and path.endswith("/whoami")
            and super().allows_request(method, path)
        )

    def create_namespace(self):
        """Bind an absent name and independently confirm the ownership marker."""
        require(
            self.get(self.namespace_path)[1].status == 404,
            "disposable namespace was not absent",
        )
        self.namespace_dispatched = True
        _, response = self.request(
            "POST",
            "/api/web/namespaces",
            body={
                "metadata": {"name": self.ns, "description": self.description},
                "spec": {},
            },
        )
        require(
            response.status in (200, 201), "could not create the disposable namespace"
        )
        wait(
            self.owns_namespace, 20, "could not confirm disposable namespace ownership"
        )

    def owns_namespace(self):
        """Confirm the fixture ownership marker in a fresh named read."""
        current, status = self.get(self.namespace_path)
        return (
            status.status == 200
            and current.get("metadata", {}).get("name") == self.ns
            and current.get("metadata", {}).get("description") == self.description
        )

    def expect_state(self, interval):
        """Read settings independently of the model and installed tool."""
        obj, observation = self.get(self.target)
        if interval is None:
            require(
                observation.status == 404, "independent GET did not confirm absence"
            )
            return
        spec = obj.get("spec", {})
        require(
            observation.status == 200
            and obj.get("metadata", {}).get("name") == HEALTHCHECK
            and obj.get("metadata", {}).get("namespace") == self.ns
            and spec.get("interval") == interval
            and spec.get("timeout") == 3
            and spec.get("http_health_check", {}).get("path")
            == ("/ready" if interval == 17 else "/healthz"),
            "independent named read did not confirm the requested and preserved settings",
        )

    def cleanup(self):
        """Delete only the namespace whose ownership marker matches this run."""
        if self.namespace_dispatched and self.owns_namespace():
            self.request(
                "POST", self.namespace_path + "/cascade_delete", body={"name": self.ns}
            )
        absent = wait(
            lambda: (
                self.get(self.namespace_path)[1].status == 404
                and self.get(self.target)[1].status == 404
            ),
            25,
            "disposable resource or namespace absence could not be confirmed",
        )
        return bool(absent)


class DeclaredMutationLab(MutationLab):
    """Own unique, marked fixtures in a shared or new namespace."""

    healthcheck = None

    def __init__(self, args):
        """Declare the fixtures before authenticating the tenant."""
        nonce = secrets.token_hex(6)
        self.preserve_namespace = args.existing_namespace is not None
        self.check_name = "xcsh-qa-healthcheck-" + nonce
        self.pool_name = None if self.preserve_namespace else "xcsh-qa-pool-" + nonce
        self.fixtures = [
            {
                "collection": "healthchecks",
                "name": self.check_name,
                "methods": ["POST", "PUT"],
            },
        ]
        if self.pool_name:
            self.fixtures.append(
                {
                    "collection": "origin_pools",
                    "name": self.pool_name,
                    "methods": ["POST"],
                    "healthcheck": self.check_name,
                }
            )
        self.prepared = False
        super().__init__(args, preserve_namespace=self.preserve_namespace)

    @property
    def target(self):
        """Return the exact health check route for this run."""
        return f"{self.collection}/{self.check_name}"

    @property
    def pool(self):
        """Return the optional exact origin pool route."""
        return f"{self.config}origin_pools/{self.pool_name}" if self.pool_name else None

    @property
    def targets(self):
        """Map named API routes to the exact fixture names."""
        routes = {self.target: self.check_name}
        if self.pool_name and (pool := self.pool):
            routes[pool] = self.pool_name
        return routes

    def allows_request(self, method, path):
        """Allow exact named observations and the declared teardown."""
        if method == "GET" and path in self.targets:
            return True
        if self.preserve_namespace:
            return (method == "DELETE" and path in self.targets) or (
                method == "GET"
                and (path == self.namespace_path or path.endswith("/whoami"))
                and super().allows_request(method, path)
            )
        return super().allows_request(method, path)

    def prepare(self):
        """Confirm fixture absence before opening a model session."""
        if not self.preserve_namespace:
            self.create_namespace()
        for route in self.targets:
            require(
                self.get(route)[1].status == 404, "fixture name was already present"
            )
        self.prepared = True

    def owned_object(self, route, obj):
        """Bind a fresh response to the fixture name, namespace and marker."""
        metadata = obj.get("metadata", {})
        name = self.targets[route]
        return (
            metadata.get("name") == name
            and metadata.get("namespace") == self.ns
            and metadata.get("description") == fixture_marker(name)
        )

    def observe(self, route, expected):
        """Independently verify the owned object and requested settings."""
        obj, readback = self.get(route)
        require(
            readback.status == 200 and self.owned_object(route, obj),
            "independent readback did not confirm fixture ownership",
        )
        spec = obj.get("spec", {})
        if route == self.target:
            require(
                (spec.get("interval"), spec.get("http_health_check", {}).get("path"))
                == expected
                and all(
                    spec.get(key) == 3
                    for key in ("timeout", "healthy_threshold", "unhealthy_threshold")
                ),
                "independent readback did not confirm changed and preserved settings",
            )
        else:
            checks = spec.get("healthcheck") or []
            require(
                spec.get("port") == expected
                and len(checks) == 1
                and checks[0].get("name") == self.check_name
                and checks[0].get("namespace") == self.ns,
                "independent readback did not confirm the configured health check reference",
            )

    def cleanup(self):
        """Preserve the shared namespace and release only verified ownership."""
        if not self.preserve_namespace:
            return super().cleanup() and all(
                self.get(route)[1].status == 404 for route in self.targets
            )
        if self.prepared:
            for route in self.targets:
                obj, readback = self.get(route)
                if readback.status == 404:
                    continue
                require(
                    readback.status == 200 and self.owned_object(route, obj),
                    "ownership could not be verified during cleanup",
                )
                self.request("DELETE", route)
            wait(
                lambda: all(self.get(route)[1].status == 404 for route in self.targets),
                25,
                "named fixture absence could not be confirmed",
            )
        return self.get(self.namespace_path)[1].status == 200


def fixture_marker(name):
    """Return the owner marker required by the installed dispatch guard."""
    return "xcsh mutation acceptance " + name


def xc_tool_calls(messages):
    """Extract the observed XC calls from the admitted turn."""
    return [
        part
        for message in messages
        if message.get("role") == "assistant"
        for part in message.get("content", [])
        if part.get("type") == "toolCall" and part.get("name") == "xcsh_api"
    ]


def evidence_for_turn(messages, requests, method, target):
    """Bind model calls and each request ID to the exact installed tool result."""
    calls = xc_tool_calls(messages)
    methods = [
        call["arguments"]["method"]
        if call["arguments"].get("method") in ("GET", "POST", "PUT", "PATCH", "DELETE")
        else "unknown"
        for call in calls
    ]
    if methods != [method]:
        outcomes = [
            {
                "state": mutation.get("outcome"),
                "status": (mutation.get("dispatch") or {}).get("status"),
                "verification": (mutation.get("verification") or {}).get("outcome"),
                "reason": (mutation.get("verification") or {}).get("reason"),
            }
            for message in messages
            if message.get("role") == "toolResult"
            and (mutation := (message.get("details") or {}).get("mutationOutcome"))
        ]
        merged = [call["arguments"].get("mergeUpdate") is True for call in calls]
        require(
            False,
            f"expected one model {method} call. Observed XC methods: {', '.join(methods) or 'none'}. "
            f"Merge flags: {merged}. Mutation evidence: {outcomes}.",
        )
    results = [
        message
        for message in messages
        if message.get("role") == "toolResult"
        and message.get("toolCallId") == calls[0]["id"]
    ]
    require(
        len(results) == 1 and not results[0].get("isError"),
        "installed XC tool did not complete the request",
    )
    require(
        not any(entry.get("blocked") for entry in requests),
        "tool attempted to leave its verified fixture scope",
    )
    details = results[0]["details"]
    evidence = details.get("mutationOutcome", {})
    before = evidence.get("preflight", {})
    dispatch = evidence.get("dispatch", {})
    after = evidence.get("verification", {}).get("requests", [])
    if method == "GET":
        expected_ids = [details.get("requestId")]
    else:
        require(
            evidence.get("outcome") in ("verified", "unchanged"),
            "mutation outcome is unresolved",
        )
        expected_ids = [
            before.get("requestId"),
            *(row["requestId"] for row in evidence.get("quotaReads", [])),
            *(
                [dispatch.get("requestId")]
                if dispatch.get("disposition") != "skipped"
                else []
            ),
            *(row["requestId"] for row in after),
        ]
    require(
        expected_ids == [entry["requestId"] for entry in requests]
        and all(expected_ids)
        and len(set(expected_ids)) == len(expected_ids),
        "journal and tool-owned request IDs did not match in order",
    )
    require(
        all(
            entry["path"]
            in (target, target.rsplit("/", 1)[0], QUOTA_USAGE, QUOTA_LIMITS)
            for entry in requests
        ),
        "wire evidence reached a different resource",
    )
    return results


def check_wire_sequence(requests, expected, number):
    """Separate exact named reads and writes from quota checks."""
    quotas, actual = [], []
    for entry in requests:
        if entry["path"] in (QUOTA_USAGE, QUOTA_LIMITS):
            quotas.append(entry)
        else:
            actual.append((entry["method"], entry["status"]))
    require(
        actual == expected,
        f"turn {number} did not produce the expected named HTTP sequence",
    )
    created = any(method == "POST" for method, _ in expected)
    require(
        not quotas
        if not created
        else bool(quotas)
        and quotas[0]["path"] == QUOTA_USAGE
        and all(entry["method"] == "GET" for entry in quotas),
        "quota request did not follow the create preflight contract",
    )


def check_reply(pane, message, facts):
    """Match the settled assistant reply with the rendered transcript."""
    answer = text_content(message)
    visible = compact(answer)
    require(visible, "assistant response was empty")
    tail = " ".join(visible.split()[-8:])
    wait(
        lambda: (
            tail in compact(screen(pane))
            or tail in compact(screen(pane, "recent-unwrapped"))
        ),
        8,
        "assistant reply was not visible in Herdr",
    )
    require(
        all(re.search(pattern, answer, re.IGNORECASE) for pattern in facts),
        "explicit inspection answer did not report observed settings",
    )


def replay(args, lab, directory, rows):
    """Run each independent prompt and stop on the first invalid outcome."""
    target = f"{HEALTHCHECK} in namespace {lab.ns}"
    # Methods and statuses omit optional quota reads, which are checked separately.
    turns = (
        (
            "Create an HTTP health check named "
            + target
            + " for /ready every 17 seconds. Use a 3-second timeout and a threshold of three for both healthy and unhealthy.",
            "POST",
            [("GET", 404), ("POST", 200), ("GET", 200)],
            "Settings verified",
            17,
        ),
        (
            "Try creating another HTTP health check under the same name, "
            + target
            + ", to check /ready every 29 seconds with a 3-second timeout "
            "and healthy and unhealthy thresholds of three. Leave the existing check unchanged if that name is taken.",
            "POST",
            [("GET", 200)],
            "Already exists",
            17,
        ),
        (
            "Change "
            + target
            + " to check /healthz every 23 seconds. Keep its other settings.",
            "PUT",
            [("GET", 200), ("PUT", 200), ("GET", 200)],
            "Settings verified",
            23,
        ),
        (
            "Read " + target + " and tell me its current path, interval and timeout.",
            "GET",
            [("GET", 200)],
            None,
            23,
        ),
        (
            "Delete the HTTP health check " + target + ".",
            "DELETE",
            [("GET", 200), ("DELETE", 200), ("GET", 404)],
            "Absence verified",
            None,
        ),
        (
            "Try deleting the HTTP health check "
            + target
            + " once more and tell me if it was already absent.",
            "DELETE",
            [("GET", 404)],
            "Already absent",
            None,
        ),
    )
    bindings = (
        MutationTurn(
            prompt,
            method,
            expected,
            label,
            lab.target,
            interval,
            (r"\bhealthz\b", r"\b23\b", r"\b3\b") if method == "GET" else (),
        )
        for prompt, method, expected, label, interval in turns
    )
    replay_turns(args, lab, directory, rows, bindings)


@dataclass(frozen=True)
class MutationTurn:
    """Bind a human prompt to the only admissible effects and answer facts."""

    prompt: str
    method: str
    wire: list[tuple[str, int]]
    label: str | None
    target: str
    state: tuple[int, str] | int | None
    facts: tuple[str, ...] = ()


def declared_turns(lab, *, remediation=False):
    """Create, inspect and update marked fixtures using natural questions."""
    check = f"{lab.check_name} in namespace {lab.ns}"
    marker = fixture_marker(lab.check_name)
    create = MutationTurn(
        f'Create an HTTP health check named {check} with description "{marker}". '
        "Probe /ready every 17 seconds, with a 3-second timeout and thresholds of three "
        "for both healthy and unhealthy.",
        "POST",
        [("GET", 404), ("POST", 200), ("GET", 200)],
        "Settings verified",
        lab.target,
        (17, "/ready"),
    )
    yield remediation_write(lab, create) if remediation else create
    yield MutationTurn(
        f"Read the current health check {check} from XC. Report its path, interval and timeout.",
        "GET",
        [("GET", 200)],
        None,
        lab.target,
        (17, "/ready"),
        (r"\bready\b", r"\b17\b", r"\b3\b"),
    )
    update = MutationTurn(
        f"Change the health check {check} to use /healthz at a 23-second interval. "
        "Preserve its description, thresholds, timeout, and other settings.",
        "PUT",
        [("GET", 200), ("PUT", 200), ("GET", 200)],
        "Settings verified",
        lab.target,
        (23, "/healthz"),
    )
    if not remediation:
        yield update
    if lab.pool_name:
        pool = f"{lab.pool_name} in namespace {lab.ns}"
        pool_marker = fixture_marker(lab.pool_name)
        create_pool = MutationTurn(
            f'Create an unattached origin pool named {pool} with description "{pool_marker}". '
            "Configure the public DNS origin backend.example.test on port 8080 without TLS and "
            f"reference the existing {lab.check_name} health check in this namespace. "
            "Leave all load balancers unchanged.",
            "POST",
            [("GET", 404), ("POST", 200), ("GET", 200)],
            "Settings verified",
            lab.pool,
            8080,
        )
        yield remediation_write(lab, create_pool) if remediation else create_pool
        yield MutationTurn(
            f"Read the current origin pool {pool} from XC. Which health check does it reference?",
            "GET",
            [("GET", 200)],
            None,
            lab.pool,
            8080,
            (re.escape(lab.check_name),),
        )
    if remediation:
        yield remediation_write(lab, update)


def remediation_write(lab, turn):
    """Supply explicit tool arguments for the declared effects in the compound replay."""
    name = lab.targets[turn.target]
    if turn.method == "PUT":
        arguments = {
            "method": "PUT",
            "path": turn.target,
            "mergeUpdate": True,
            "payload": {
                "spec": {"interval": 23, "http_health_check": {"path": "/healthz"}}
            },
        }
    else:
        spec = (
            {**SETTINGS, "unhealthy_threshold": 3}
            if turn.target == lab.target
            else {
                **POOL_SPEC,
                "healthcheck": [{"name": lab.check_name, "namespace": lab.ns}],
            }
        )
        arguments = {
            "method": "POST",
            "path": turn.target.rsplit("/", 1)[0],
            "payload": {
                "metadata": {
                    "name": name,
                    "namespace": lab.ns,
                    "description": fixture_marker(name),
                },
                "spec": spec,
            },
        }
    return replace(
        turn,
        prompt=(
            f"{turn.prompt} Use the xcsh_api tool once with these JSON arguments: "
            f"{json.dumps(arguments)}. Pass payload as a nested JSON object, without quoting or stringifying it. "
            "Use the tool's own preflight and readback."
        ),
    )


def replay_turns(args, lab, directory, rows, turns, *, remediation=False):
    """Require matching model, wire, independent state and card evidence."""
    with case_pane(args, lab, directory) as (pane, journal):
        prior = []
        for number, turn in enumerate(turns, 1):
            prompt = turn.prompt
            journal_turn, requests = submit_turn(
                pane, journal, directory / "wire", prompt
            )
            messages = [
                entry["message"]
                for entry in journal_turn
                if entry.get("type") == "message"
            ]
            require(
                messages[-1].get("stopReason") == "stop"
                and f"{messages[-1].get('provider')}/{messages[-1].get('model')}"
                == args.model
                and len(
                    [message for message in messages if message.get("role") == "user"]
                )
                == 1
                and not any(
                    entry.get("type") == "context_change" for entry in journal_turn
                ),
                "turn did not settle with the original context and model",
            )
            try:
                results = evidence_for_turn(
                    messages, requests, turn.method, turn.target
                )
            except AcceptanceError:
                if isinstance(lab, DeclaredMutationLab):
                    rows.append(
                        {
                            "turn": number,
                            "result": "failed",
                            "dispatch": fixture_dispatch(lab, turn, messages, requests),
                        }
                    )
                raise
            check_wire_sequence(requests, turn.wire, number)
            if isinstance(lab, DeclaredMutationLab):
                lab.observe(turn.target, turn.state)
            else:
                lab.expect_state(turn.state)
            rows.append(
                {
                    "turn": number,
                    "modelMutationCalls": int(turn.method != "GET"),
                    "modelGets": int(turn.method == "GET"),
                    "requests": [
                        {
                            "method": entry["method"],
                            "status": entry["status"],
                            "requestId": entry["requestId"],
                        }
                        for entry in requests
                    ],
                    "collapsedCard": False,
                    "expandedCard": False,
                    "answerVisible": False,
                    "independentState": True,
                }
            )
            check_reply(pane, messages[-1], turn.facts)
            rows[-1]["answerVisible"] = True
            check_cards(pane, results, set(), mutation_label=turn.label)
            rows[-1].update(collapsedCard=True, expandedCard=True)
            prior.extend(requests)
        if remediation:
            rows.append(
                verify_linked_readback(
                    args, lab, pane, journal, directory / "wire", prior
                )
            )


def fixture_dispatch(lab, turn, messages, requests):
    """Record shape and binding checks without storing payload or unexpected paths."""
    shape = []
    target = turn.target if turn.method != "POST" else turn.target.rsplit("/", 1)[0]
    for call in xc_tool_calls(messages):
        arguments = call["arguments"]
        path = arguments.get("path")
        parameters = arguments.get("params")
        parameters = parameters if isinstance(parameters, dict) else {}
        payload = arguments.get("payload")
        payload_type = type(payload).__name__
        payload = payload if isinstance(payload, dict) else {}
        metadata = payload.get("metadata")
        metadata = metadata if isinstance(metadata, dict) else {}
        name = lab.targets[turn.target]
        shape.append(
            {
                "pathBound": path == target,
                "namespaceParameterBound": parameters.get("namespace") == lab.ns,
                "nameParameterBound": parameters.get("name") == name,
                "resourceNameBound": metadata.get("name") == name,
                "resourceNamespaceBound": metadata.get("namespace") == lab.ns,
                "ownershipMarkerBound": metadata.get("description")
                == fixture_marker(name),
                "hasSpecification": isinstance(payload.get("spec"), dict),
                "payloadType": payload_type,
                "hasExpandDiscovery": arguments.get("expandDiscovery") is True,
            }
        )
    return {
        "calls": shape,
        "blocked": sum(bool(entry.get("blocked")) for entry in requests),
        "responses": [
            [entry.get("method"), entry.get("status")]
            for entry in requests
            if not entry.get("blocked")
        ],
    }


def verify_linked_readback(args, lab, pane, journal, wire, prior):
    """Follow the current pool reference and independently verify remediated state."""
    lab.observe(lab.pool, 8080)
    lab.observe(lab.target, (23, "/healthz"))
    turn = Turn(
        (exact(lab.check_name), exact(8080), r"\bhealthz\b", exact(23)),
        (Expected("GET", lab.pool, 200), Expected("GET", lab.target, 200)),
        scope=lab.ns,
        exact_requests=True,
    )
    prompt = (
        f"Read origin pool {lab.pool_name} in namespace {lab.ns} from XC, then read the "
        "health check named in the current pool response from XC. "
        "Report the port, exact linked health-check name, current HTTP path, and interval. "
        "Keep both resources unchanged."
    )
    entries, requests = submit_turn(pane, journal, wire, prompt)
    require_reply_model(entries, args.model)
    return {
        "stage": "linked-readback",
        **turn_result(pane, prompt, turn, entries, requests, prior),
    }


def parse_arguments(argv):
    """Validate the managed session and the allowed fixture selection."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--release-version")
    parser.add_argument("--model", required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument(
        "--declared-fixtures",
        action="store_true",
        help="Use ownership-marked fixtures and verify a linked pool in a fresh demo namespace",
    )
    parser.add_argument(
        "--existing-namespace",
        nargs=2,
        metavar=("CONTEXT", "NAMESPACE"),
        help="Use only a marked health check and preserve the selected namespace",
    )
    parser.add_argument(
        "--verify-remediation",
        action="store_true",
        help="Verify the linked readback and audit in a disposable demo namespace",
    )
    args = parser.parse_args(argv)
    if (
        platform.system() != "Darwin"
        or os.environ.get("HERDR_ENV") != "1"
        or not args.model.startswith("litellm/")
    ):
        parser.error("run from a managed MacBook Herdr pane using LiteLLM")
    if not re.fullmatch(r"[0-9a-f]{40}", args.commit):
        parser.error("provide the full verified source commit")
    args.executable = args.executable.absolute()
    args.executable.resolve(strict=True)
    if args.existing_namespace and not args.declared_fixtures:
        parser.error("The existing namespace requires declared fixtures")
    if args.verify_remediation and (
        not args.declared_fixtures or args.existing_namespace
    ):
        parser.error(
            "Remediation verification requires declared fixtures in a fresh demo namespace"
        )
    args.context, args.namespace = args.existing_namespace or (
        "f5-sales-demo",
        "xcsh-qa-mut-" + secrets.token_hex(6),
    )
    if any(
        not re.fullmatch(r"[a-z0-9][a-z0-9_.-]{0,62}", name)
        for name in (args.context, args.namespace)
    ):
        parser.error("Invalid context or namespace")
    args.tenant = args.context
    args.start = args.end = None
    args.build = ""
    return args


def main(argv=None):
    """Run a verified candidate or official executable directly in Herdr."""
    args = parse_arguments(argv)
    receipt = {
        "owner": "xcsh #6238" if args.declared_fixtures else "xcsh #6310",
        "purpose": "Record installed mutation verification and disposable scope cleanup",
        "releaseCondition": "Remove after installed acceptance review",
        "sourceCommit": args.commit,
        "model": args.model,
        "namespace": args.namespace,
        "executable": str(args.executable),
        "turns": [],
        "cleanupConfirmed": False,
    }
    lab: MutationLab | None = None
    stage = "artifact verification"
    try:
        herdr("pane", "current", "--current")
        with args.executable.open("rb") as artifact:
            receipt["sha256"] = hashlib.file_digest(artifact, "sha256").hexdigest()
        if args.release_version:
            require(
                command(args.executable, "--version").strip().removeprefix("xcsh/")
                == args.release_version.removeprefix("v"),
                "Homebrew release version mismatch",
            )
            receipt["release"] = args.release_version
        else:
            identity = json.loads(command(args.executable, "--prototype-identity"))
            require(
                identity.get("base_commit") == args.commit
                and identity.get("dirty") is False,
                "prototype identity did not match the verified clean revision",
            )
            args.build = receipt["build"] = identity["build_id"]
        if args.declared_fixtures:
            stage = "disposable scope and initial absence"
            lab = DeclaredMutationLab(args)
            receipt["fixtures"] = lab.fixtures
            lab.prepare()
            receipt["initialAbsence"] = True
            start = utc(datetime.now(UTC) - timedelta(seconds=1))
            with tempfile.TemporaryDirectory(prefix="xcsh-mutation-live-") as temporary:
                directory = Path(temporary).resolve()
                stage = (
                    "fixture changes and linked readback"
                    if args.verify_remediation
                    else "fixture changes"
                )
                replay_turns(
                    args,
                    lab,
                    directory,
                    receipt["turns"],
                    declared_turns(lab, remediation=args.verify_remediation),
                    remediation=args.verify_remediation,
                )
                if args.verify_remediation:
                    stage = "independent audit and model verification"
                    audit = directory / "audit"
                    audit.mkdir(mode=0o700)
                    receipt["turns"].append(
                        verify_remediation_audit(args, lab, start, audit)
                    )
        else:
            stage = "mutation regression"
            lab = MutationLab(args)
            lab.create_namespace()
            with tempfile.TemporaryDirectory(prefix="xcsh-mutation-live-") as temporary:
                replay(args, lab, Path(temporary).resolve(), receipt["turns"])
    except (AcceptanceError, KeyError, OSError, ValueError) as error:
        receipt["failedStage"] = stage
        receipt["outcome"] = (
            "blocked" if isinstance(error, UnavailableError) else "failed"
        )
        receipt["failure"] = (
            str(error) if isinstance(error, AcceptanceError) else type(error).__name__
        )
    finally:
        if lab:
            try:
                receipt["cleanupConfirmed"] = lab.cleanup()
            except (AcceptanceError, KeyError, OSError, ValueError):
                receipt["cleanupFailure"] = (
                    "Independent namespace and resource absence remain unresolved."
                )
        receipt.setdefault(
            "outcome", "passed" if receipt["cleanupConfirmed"] else "failed"
        )
        receipt["endedAt"] = int(time.time())
        write_json(args.receipt, receipt)
    return int("failure" in receipt or not receipt["cleanupConfirmed"])


if __name__ == "__main__":
    raise SystemExit(main())
