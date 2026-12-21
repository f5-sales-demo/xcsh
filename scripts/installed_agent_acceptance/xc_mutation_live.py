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
from pathlib import Path

from .common import AcceptanceError, require, text_content, write_json
from .xc_api_live import (
    case_pane,
    check_cards,
    compact,
    herdr,
    read_entries,
    screen,
    settled_entries,
    wait,
)
from .xc_api_live_lab import Lab, command

QUOTA_USAGE = "/api/web/namespaces/system/quota/usage"
QUOTA_LIMITS = "/api/web/namespaces/system/quota/limits"
HEALTHCHECK = "xcsh-qa-healthcheck"


class MutationLab(Lab):
    """Own exactly one disposable namespace and one HTTP health check."""

    healthcheck = HEALTHCHECK

    def __init__(self, args):
        """Verify the saved tenant before provisioning a disposable scope."""
        self.namespace_dispatched = False
        self.description = "xcsh mutation acceptance " + args.namespace
        super().__init__(args, require_existing_namespace=False)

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


def evidence_for_turn(messages, requests, method, lab):
    """Bind model calls and each request ID to the exact installed tool result."""
    calls = [
        part
        for message in messages
        if message.get("role") == "assistant"
        for part in message.get("content", [])
        if part.get("type") == "toolCall" and part.get("name") == "xcsh_api"
    ]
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
            entry["path"] in (lab.target, lab.collection, QUOTA_USAGE, QUOTA_LIMITS)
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
    require(
        not quotas
        if number != 1
        else bool(quotas)
        and quotas[0]["path"] == QUOTA_USAGE
        and all(entry["method"] == "GET" for entry in quotas),
        "quota request did not follow the create preflight contract",
    )


def check_reply(pane, message, method):
    """Match the settled assistant reply with the rendered transcript."""
    answer = compact(text_content(message))
    require(answer, "assistant response was empty")
    tail = " ".join(answer.split()[-8:])
    wait(
        lambda: (
            tail in compact(screen(pane))
            or tail in compact(screen(pane, "recent-unwrapped"))
        ),
        8,
        "assistant reply was not visible in Herdr",
    )
    if method == "GET":
        require(
            all(
                re.search(pattern, answer)
                for pattern in (r"\bhealthz\b", r"\b23\b", r"\b3\b")
            ),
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
    with case_pane(args, lab, directory) as (pane, journal):
        for number, (prompt, method, expected, label, interval) in enumerate(turns, 1):
            start = len(read_entries(journal))
            wire_start = len(read_entries(directory / "wire"))
            herdr("pane", "run", pane, prompt)
            journal_turn = wait(
                lambda start=start, prompt=prompt: settled_entries(
                    pane, journal, start, prompt
                ),
                150,
                "fresh mutation turn did not settle",
            )
            messages = [
                entry["message"]
                for entry in journal_turn
                if entry.get("type") == "message"
            ]
            require(
                messages[-1].get("stopReason") == "stop"
                and len(
                    [message for message in messages if message.get("role") == "user"]
                )
                == 1
                and not any(
                    entry.get("type") == "context_change" for entry in journal_turn
                ),
                "turn did not settle in its original bound context",
            )
            requests = read_entries(directory / "wire")[wire_start:]
            results = evidence_for_turn(messages, requests, method, lab)
            check_wire_sequence(requests, expected, number)
            check_reply(pane, messages[-1], method)
            lab.expect_state(interval)
            rows.append(
                {
                    "turn": number,
                    "modelMutationCalls": int(method != "GET"),
                    "modelGets": int(method == "GET"),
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
                    "independentState": True,
                }
            )
            check_cards(pane, results, set(), mutation_label=label)
            rows[-1].update(collapsedCard=True, expandedCard=True)


def main(argv=None):
    """Run a verified candidate or official executable directly in this Herdr session."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--release-version")
    parser.add_argument("--model", required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    args = parser.parse_args(argv)
    if (
        platform.system() != "Darwin"
        or os.environ.get("HERDR_ENV") != "1"
        or not args.model.startswith("litellm/")
    ):
        parser.error("run from a managed MacBook Herdr pane using LiteLLM")
    if not re.fullmatch(r"[0-9a-f]{40}", args.commit):
        parser.error("provide the full verified source commit")
    args.executable = args.executable.resolve(strict=True)
    args.context = args.tenant = "f5-sales-demo"
    args.namespace = "xcsh-qa-mut-" + secrets.token_hex(6)
    args.start = args.end = None
    args.build = ""
    receipt = {
        "owner": "xcsh #6310",
        "purpose": "Record installed mutation verification and disposable scope cleanup",
        "releaseCondition": "Remove after installed acceptance review",
        "sourceCommit": args.commit,
        "model": args.model,
        "namespace": args.namespace,
        "executable": str(args.executable),
        "turns": [],
        "cleanupConfirmed": False,
    }
    lab = None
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
        lab = MutationLab(args)
        lab.create_namespace()
        with tempfile.TemporaryDirectory(prefix="xcsh-mutation-live-") as temporary:
            replay(args, lab, Path(temporary).resolve(), receipt["turns"])
    except (AcceptanceError, KeyError, OSError, ValueError) as error:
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
        receipt["endedAt"] = int(time.time())
        write_json(args.receipt, receipt)
    return int("failure" in receipt or not receipt["cleanupConfirmed"])


if __name__ == "__main__":
    raise SystemExit(main())
