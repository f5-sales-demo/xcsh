"""Natural-language XC mutation and explicit inspection turns."""

from __future__ import annotations

import dataclasses
from http import HTTPStatus
from typing import TYPE_CHECKING

from .common import require, text_content
from .conversation_cases import Call, CardEvidence, Exchange, Turn, api
from .profiles import messages_in
from .xc_api_prompts import (
    AUTO_CERT_CLEANUP,
    AUTO_CERT_FOLLOW_UP,
    HC,
    LB,
    QUOTA,
    bind_prompt,
)

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

    from .common import Json
    from .terminal import Terminal


def mutation_sequence(
    names: dict[str, str],
    crud: Callable[[str, dict[str, str]], tuple[Turn, ...]],
) -> tuple[Turn, ...]:
    """Bind natural prompts and strict model-call checks to the transport cases."""

    def strict(case: str) -> Turn:
        turn = crud(case, names)[0]
        return dataclasses.replace(
            turn, calls=(dataclasses.replace(turn.calls[0], strict_mutation=True),)
        )

    create = strict("create-healthcheck")
    duplicate = dataclasses.replace(
        strict("duplicate-create"),
        prompt="Create the same HTTP health check {hc} in {ns} with /ready, "
        "a 23-second interval and a 3-second timeout.".format_map(names),
    )
    update = strict("update-healthcheck")
    update_call = update.calls[0]
    update = dataclasses.replace(
        update,
        calls=(
            dataclasses.replace(
                update_call,
                arguments={**update_call.arguments, "mergeUpdate": True},
            ),
        ),
    )
    prompt = bind_prompt("mutation-one-call", names)
    path = f"{HC.format_map(names)}/{names['hc']}"
    inspect = Turn(
        prompt.prompt,
        (api("GET", path, r"/healthz"),),
        (Exchange("GET", path, 200),),
        answer="The health check uses /healthz and a 23-second interval.",
        facts=(r"/healthz", r"\b23\b"),
    )
    return (
        create,
        duplicate,
        update,
        inspect,
        strict("delete-healthcheck"),
        strict("absent-healthcheck"),
    )


AUTO_CERT_CASES = ("auto-cert-provisioning", "auto-cert-quota", "auto-cert-job")


def auto_cert_sequence(case: str, names: dict[str, str]) -> tuple[Turn, ...]:
    """Exercise certificate observations without changing the mutation transport."""
    collection = LB.format_map(names)
    target = f"{collection}/{names['lb']}"
    uid = f"created-{names['lb'].removeprefix('lb-')}"
    spec = {
        "https_auto_cert": {
            "tls_config": {"default_security": {}},
            "default_header": {},
            "no_mtls": {},
        },
        "domains": [f"{names['lb']}.example.test"],
        "do_not_advertise": {},
    }
    quota = case == "auto-cert-quota"
    prompt = bind_prompt(case, names)
    create_call = dataclasses.replace(
        api(
            "POST",
            collection,
            "quota exhausted" if quota else "Certificate pending",
            {"metadata": {"name": names["lb"], "namespace": names["ns"]}, "spec": spec},
            error=quota,
        ),
        strict_mutation=True,
    )
    preflight = (Exchange("GET", target, 404), Exchange("GET", QUOTA, 200))
    create = Turn(
        prompt.prompt
        + (
            " Only create the configuration."
            if case == "auto-cert-provisioning"
            else ""
        ),
        (create_call,),
        preflight
        if quota
        else (
            *preflight,
            Exchange("POST", collection, 200),
            Exchange("GET", target, 200),
        ),
        answer="Tenant quota exhausted. No create request was sent."
        if quota
        else "The load balancer configuration was verified. The certificate is pending. Check again in about one minute.",
        facts=(r"quota exhausted",)
        if quota
        else (r"configuration was verified", r"certificate is pending", r"one minute"),
        outcome="quota exhausted" if quota else "configuration was verified",
        card=CardEvidence(
            prompt.collapsed,
            ("No create request was sent",)
            if quota
            else ("spec.cert_state", target, "about one minute"),
            ("Automatic certificate",) if quota else (),
        ),
    )
    if quota:
        return (create,)

    if case == "auto-cert-job":
        return (
            dataclasses.replace(
                create,
                calls=(
                    create_call,
                    Call(
                        "domain_challenge_pending",
                        {
                            "action": "start",
                            "handoffId": "{certificate-handoff}",
                            "namespace": names["ns"],
                            "name": names["lb"],
                        },
                        "Certificate job .* started",
                    ),
                ),
                exchanges=(*create.exchanges, Exchange("GET", target, 200)),
                answer="The load balancer configuration was verified. The certificate job started.",
                facts=(r"configuration was verified", r"job .* started"),
            ),
            Turn(
                AUTO_CERT_FOLLOW_UP,
                (
                    Call(
                        "domain_challenge_pending",
                        {
                            "action": "check",
                            "maxMinutes": 10,
                            "namespace": names["ns"],
                            "name": names["lb"],
                        },
                        "already running",
                    ),
                ),
                answer="The certificate verification job is already running.",
                facts=(r"already running",),
            ),
            _certificate_cleanup(target, names),
        )

    duplicate = Turn(
        "Repeat the same create request for that load balancer.",
        (dataclasses.replace(create_call, evidence="already exists"),),
        (Exchange("GET", target, 200),),
        answer="The load balancer already exists. No create was sent. Its certificate is pending.",
        facts=(r"already exists", r"certificate is pending"),
        outcome="already exists",
        card=CardEvidence(
            "Already exists · Certificate pending",
            ("No create request was sent", "spec.cert_state"),
        ),
    )

    def check(
        outcome: str,
        proof: str,
        answer: str,
        expanded: str,
        *,
        prompt_text: str | None = None,
    ) -> Turn:
        call = api("GET", target, proof)
        return Turn(
            (prompt_text or AUTO_CERT_FOLLOW_UP)
            + " Use one xcsh_api GET to inspect the original object.",
            (
                dataclasses.replace(
                    call, arguments={**call.arguments, "expectedCertificateUid": uid}
                ),
            ),
            (Exchange("GET", target, 200),),
            answer=answer,
            facts=(answer.rstrip("."),),
            card=CardEvidence(
                f"Configuration read · Certificate {outcome}",
                (expanded, "Next check in the same XC context"),
            ),
        )

    return (
        create,
        duplicate,
        check(
            "valid",
            "CertificateValid",
            "XC reports that the certificate is valid.",
            "spec.cert_state",
        ),
        check(
            "needs attention",
            "XC supplied CNAME",
            "Publish the CNAME challenge before rechecking.",
            "get_spec.auto_cert_info.auto_cert_state",
            prompt_text="Has the DNS validation finished?",
        ),
        check(
            "needs attention",
            "AutoCertDomainRateLimited",
            "The certificate authority has rate limited issuance.",
            "after the limit clears",
            prompt_text="What is holding up the certificate now?",
        ),
        check(
            "unknown",
            "returned no certificate state",
            "XC returned no certificate state.",
            "returned no certificate state",
            prompt_text="Can XC confirm the certificate status now?",
        ),
        check(
            "unknown",
            "conflicting certificate states",
            "XC returned conflicting certificate states.",
            "spec.auto_cert_info.auto_cert_state",
            prompt_text="Check the certificate status again.",
        ),
        check(
            "unknown",
            "different resource UID",
            "That name now belongs to a different resource UID.",
            "different resource UID",
            prompt_text="Can you confirm the original certificate now?",
        ),
        _certificate_cleanup(target, names),
    )


def _certificate_cleanup(target: str, names: dict[str, str]) -> Turn:
    return Turn(
        AUTO_CERT_CLEANUP.format_map(names),
        (
            dataclasses.replace(
                api("DELETE", target, "Absence verified"), strict_mutation=True
            ),
        ),
        (
            Exchange("GET", target, 200),
            Exchange("DELETE", target, 200),
            Exchange("GET", target, 404),
        ),
        answer="The disposable load balancer was deleted and absence was verified.",
        facts=(r"absence was verified",),
        outcome="absence was verified",
        card=CardEvidence("Absence verified", ("HTTP 404",)),
    )


def replay_call_arguments(call: Call, first: Json) -> Json:
    """Resolve a synthetic certificate handoff from the observed create result."""
    arguments = call.arguments
    if arguments.get("handoffId") != "{certificate-handoff}":
        return arguments
    provisioning = (first.get("details") or {}).get("certificateProvisioning") or {}
    handoff = provisioning.get("handoff") or {}
    require(bool(handoff.get("id")), "verified create lacks certificate handoff")
    return {**arguments, "handoffId": handoff["id"]}


def scripted_arguments_match(call: Call, actual: Json, first: Json) -> bool:
    """Compare arguments against the admitted call, including safe defaults."""
    expected = replay_call_arguments(call, first)
    if (
        call.name == "xcsh_api"
        and expected.get("method") == "GET"
        and "expandDiscovery" not in actual
        and expected.get("expandDiscovery") is False
    ):
        expected = {
            key: value for key, value in expected.items() if key != "expandDiscovery"
        }
    return actual == expected


def check_certificate_completion(
    terminal: Terminal, profile: Path, turn: Turn, events: list[Json], *, enabled: bool
) -> None:
    """Observe the separate job completion and its one named XC read."""
    if not enabled or turn.prompt != AUTO_CERT_FOLLOW_UP:
        return
    pending_at = len(events)
    terminal.wait(
        lambda: any(
            message.get("role") == "assistant"
            and "XC issued the certificate" in text_content(message)
            for message in messages_in(profile)
        ),
        "certificate-separate-completion-turn",
        seconds=75,
    )
    reads = [event for event in events[pending_at:] if event["method"] == "GET"]
    target = turn.calls[0].arguments
    expected = f"/api/config/namespaces/{target['namespace']}/http_loadbalancers/{target['name']}"
    require(
        len(reads) == 1
        and reads[0]["path"] == expected
        and reads[0]["status"] == HTTPStatus.OK,
        "certificate completion did not use exactly one additional named read",
    )
    terminal.capture(
        "certificate-completed",
        required=("XC certificate valid", "live TLS skipped"),
    )
