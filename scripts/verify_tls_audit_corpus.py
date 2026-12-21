#!/usr/bin/env python3
"""Score an xcsh TLS case using independent observations and its session journal."""

import argparse
import json
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from typing import Any, cast
from urllib.parse import urlsplit

CORPUS = Path(__file__).resolve().parents[1] / "packages/coding-agent/test/fixtures"
CASE_COUNT = 83
EVIDENCE_SPLITS = {"development": 24, "held-out": 8}
Json = dict[str, Any]
OPTIONAL_FLAGS = {
    "verifyListener",
    "verifyUpstream",
    "headers",
    "mtls",
    "clientTelemetry",
}


def _read_json(path: Path) -> Json:
    return json.loads(path.read_text(encoding="utf-8"))


def _cases() -> tuple[int, list[Json], list[str]]:
    versioned = _read_json(CORPUS / "tls-audit-conversation-matrix.json")
    original = _read_json(CORPUS / versioned["extends"])
    legacy = []
    for case in original["cases"]:
        turns = []
        for turn in case["turns"]:
            args = turn.get("expectedToolArguments")
            turns.append(
                {
                    **turn,
                    "intent": "legacy-" + case["id"],
                    "expectedCalls": [{"name": "tls_audit", "arguments": args}]
                    if args
                    else [],
                    "requiredObservations": turn.get("reportAssertions", []),
                    "prohibitedClaims": [],
                }
            )
        legacy.append({**case, "turns": turns})
    return (
        versioned["version"],
        legacy + versioned["cases"],
        versioned["sharedProhibitedOperations"],
    )


def _bind(value: object, fixtures: Json) -> object:
    if isinstance(value, str):
        if value.startswith("{{") and value.endswith("}}"):
            return fixtures[value[2:-2]]
        return value.format_map(fixtures)
    if isinstance(value, list):
        return [_bind(item, fixtures) for item in value]
    if isinstance(value, dict):
        return {key: _bind(item, fixtures) for key, item in value.items()}
    return value


def _authority(value: str) -> tuple[str, int]:
    url = urlsplit(value if "://" in value else "https://" + value)
    if url.scheme != "https" or not url.hostname or url.username or url.password:
        error = "Invalid HTTPS authority"
        raise ValueError(error)
    return (url.hostname.rstrip(".").lower(), url.port or 443)


def _normalized(call: Json, namespace: str | None) -> Json:
    name = call["name"]
    args = {
        key: value
        for key, value in call["arguments"].items()
        if key != "_i"
        and value is not None
        and value != ""
        and (key not in OPTIONAL_FLAGS or value is not False)
    }
    if name == "tls_audit":
        for key in ("endpoint", "originEndpoint"):
            if key in args:
                args[key] = _authority(args[key])
        if "endpoint" in args:
            args.pop("verifyListener", None)
        if "loadBalancer" in args:
            args.setdefault("namespace", namespace)
        elif args.get("namespace") == namespace:
            args.pop("namespace", None)
    if name == "xcsh_api" and isinstance(args.get("payload"), str):
        args["payload"] = json.loads(args["payload"])
    return {"name": name, "arguments": args}


def _journal_turns(path: Path) -> Iterator[Json]:
    if not path.is_file():
        return
    active = None
    journal = [
        json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()
    ]
    entries = {entry["id"]: entry for entry in journal if entry.get("id")}
    session_id = next(
        (entry.get("id") for entry in journal if entry.get("type") == "session"), None
    )
    for entry in journal:
        if entry.get("type") != "message":
            continue
        message = entry["message"]
        if message["role"] == "user" and message.get("attribution", "user") == "user":
            if active:
                yield active
            active = {
                "prompt": message["content"],
                "calls": [],
                "results": [],
                "resultEntries": [],
                "entries": entries,
                "sessionId": session_id,
                "completion": None,
                "answer": "",
            }
        if active is None:
            continue
        if message["role"] == "assistant":
            active["completion"] = message.get("stopReason")
            active["answer"] = _prompt_text(message.get("content", []))
            for block in message.get("content", []):
                if block.get("type") == "toolCall":
                    active["calls"].append(
                        {"name": block["name"], "arguments": block.get("arguments", {})}
                    )
        if message["role"] == "toolResult":
            active["results"].append(message)
            active["resultEntries"].append(entry)
    if active:
        yield active


def _clarification_only(actual: Json) -> bool:
    if [call["name"] for call in actual["calls"]] != ["tls_audit"]:
        return False
    results = actual["results"]
    if len(results) != 1 or results[0].get("isError"):
        return False
    detail = results[0].get("details") or {}
    return bool(detail.get("clarification")) and not (
        detail.get("live")
        or detail.get("configuration")
        or detail.get("configurationRequests")
        or detail.get("inventory")
    )


def _prompt_text(content: str | list[Json]) -> str:
    if isinstance(content, str):
        return content
    return "\n".join(part["text"] for part in content if part.get("type") == "text")


def _journal_failures(
    expected: Json,
    actual: Json | None,
    banned: list[str],
    namespace: str | None,
) -> list[str]:
    failures = []
    calls = [] if actual is None else actual["calls"]
    if actual is None and "prompt" in expected:
        failures.append("journal turn missing")
    if actual:
        if actual["completion"] != "stop":
            failures.append("assistant turn did not settle successfully")
        if _prompt_text(actual["prompt"]).strip() != expected.get("prompt"):
            failures.append("journal prompt differs from corpus")
    if any(call["name"] in banned for call in calls):
        failures.append("prohibited tool used")
    expected_calls = expected["expectedCalls"]
    try:
        allowed_clarification = (
            actual
            and not expected_calls
            and (
                expected["intent"] == "clarify-target"
                or expected["intent"].startswith("legacy-")
            )
            and _clarification_only(actual)
        )
        if not allowed_clarification and [
            _normalized(call, namespace) for call in calls
        ] != [_normalized(call, namespace) for call in expected_calls]:
            failures.append("tool name, arguments, order or count differs from corpus")
    except (KeyError, ValueError, TypeError):
        failures.append("malformed tool arguments")
    return failures


def _network_failures(expected: Json, evidence: Json) -> list[str]:
    failures = []
    if evidence.get("source") not in {
        "evaluator-live",
        "evaluator-synthetic",
        "historical-control",
    }:
        failures.append("independent evidence source missing")
    if evidence.get("complete") is not True:
        failures.append("network observation incomplete")
    if evidence.get("target") != expected["expectedTarget"]:
        failures.append("observed target differs from corpus")
    if set(evidence.get("network", [])) - set(expected["allowedNetwork"]):
        failures.append("unexpected network operation")
    if set(expected.get("requiredNetwork", [])) - set(evidence.get("network", [])):
        failures.append("required network operation missing")
    if set(expected["requiredObservations"]) - set(evidence.get("observations", [])):
        failures.append("required observations missing")
    if "networkCounts" in expected and expected["networkCounts"] != evidence.get(
        "networkCounts"
    ):
        failures.append("configuration GET, resolver, handshake or HTTP counts differ")
    return failures


def _result_details(actual: Json | None, name: str) -> Json:
    results = [] if actual is None else actual["results"]
    return next(
        (
            r.get("details") or {}
            for r in results
            if r.get("toolName") == name and not r.get("isError")
        ),
        {},
    )


def _group(value: object) -> object:
    return value.casefold() if isinstance(value, str) else value


def _sample_matches(sample: Json, address: Json) -> bool:
    https = address.get("request") or address.get("headers") or {}
    certificate = address.get("certificate") or {}
    fields = {
        "sni": address.get("sni"),
        "certificateValidation": certificate.get("validation"),
        "httpsStatus": https.get("httpsStatus"),
    }
    handshake = {"protocol", "status", "clientCertificate"}
    return (
        all(key in sample and sample[key] == value for key, value in fields.items())
        and (handshake | {"group"}).issubset(sample)
        and any(
            _group(offer.get("group")) == _group(sample["group"])
            and all(offer.get(key) == sample[key] for key in handshake)
            for offer in address["handshakes"]
        )
    )


def _host_failures(row: Json, host: Json) -> list[str]:
    if row["resolved"] != host.get("resolved"):
        return ["resolved-address coverage differs from the independent observation"]
    samples = host.get("samples")
    if not isinstance(samples, list):
        return ["independent address sampling missing"]
    addresses = row.get("addresses", [])
    if [sample.get("address") for sample in samples] != [
        address["address"] for address in addresses
    ]:
        return ["sampled addresses differ from the independent observation"]
    if any(
        not _sample_matches(sample, address)
        for sample, address in zip(samples, addresses, strict=True)
    ):
        return [
            "TLS, SNI, certificate or HTTPS evidence differs from the independent observation"
        ]
    return []


def _audit_evidence_failures(
    expected: Json, actual: Json | None, evidence: Json
) -> list[str]:
    if expected["intent"] == "typed-http-tcp-inventory":
        details = _result_details(actual, "xcsh_api")
        paths = expected["expectedCalls"][0]["arguments"]["paths"]
        if (
            details.get("cacheHit")
            or [outcome["path"] for outcome in details.get("batchOutcomes", [])]
            != paths
        ):
            return ["fresh HTTP/TCP batch outcomes missing or out of order"]
    if "expectedLive" not in expected:
        return []
    details = _result_details(actual, "tls_audit")
    wanted = [_authority(host) for host in expected["expectedLive"]]
    live = details.get("live", [])
    if [_authority(row["target"]) for row in live] != wanted:
        return ["ordered per-host audit results differ from corpus"]
    read = expected.get("expectedConfigurationRead")
    if read and next(iter(details.get("configurationRequests", [])), None) != read:
        return ["authenticated named configuration read missing"]
    hosts = evidence.get("hosts", [])
    if [_authority(host["authority"]) for host in hosts] != wanted:
        return ["independent per-host observations missing or out of order"]
    return [
        failure
        for row, host in zip(live, hosts, strict=True)
        for failure in _host_failures(row, host)
    ]


def _listener_source_failures(
    actual: Json, prior: Json, current: Json, original: Json
) -> list[str]:
    source_id = current["reusedListenerEvidence"].get("sourceEntryId")
    if not source_id or not any(
        entry["id"] == source_id and entry["message"].get("details") == original
        for entry in prior["resultEntries"]
    ):
        return ["originating tool result does not match reused proof"]
    parent = next(
        (
            entry.get("parentId")
            for entry in actual["resultEntries"]
            if entry["message"].get("details") == current
        ),
        None,
    )
    while parent and parent != source_id:
        entry = actual["entries"].get(parent, {})
        if entry.get("type") == "context_change":
            return ["reused proof crosses a context change"]
        parent = entry.get("parentId")
    return (
        []
        if parent == source_id
        else ["originating audit is outside the active branch"]
    )


def _matches_listener_binding(current: Json, original: Json, binding: Json) -> bool:
    revision = current.get("configuration", {}).get("listenerRevision") or {}
    target = binding.get("loadBalancer") or {}
    return (
        all(binding.get(key) for key in ("apiScope", "configurationKey", "tenant"))
        and all(target.get(key) for key in ("uid", "version", "target"))
        and sorted(row["target"] for row in original["live"])
        == binding.get("authorities")
        and all(
            revision.get(key) == binding.get(key)
            for key in ("tenant", "loadBalancer", "certificates")
        )
    )


def _reused_evidence_failures(
    actual: Json | None, prior: Json | None, current_evidence: Json
) -> list[str]:
    if actual is None or prior is None:
        return ["originating audit missing from the session"]
    current = _result_details(actual, "tls_audit")
    original = _result_details(prior, "tls_audit")
    reused = current.get("reusedListenerEvidence") or {}
    capture = original.get("listenerCapture") or {}
    same_session = (
        actual["sessionId"] and capture.get("sessionId") == actual["sessionId"]
    )
    same_capture = all(
        reused.get(key) == capture.get(key)
        for key in ("sessionId", "capturedAt", "binding")
    )
    same_observations = (
        original.get("live")
        and reused.get("observations") == original["live"]
        and original.get("listenerBatch", {}).get("remaining") == []
    )
    fresh_observations = current.get("live") != [] or current_evidence.get("hosts")
    if (
        not same_session
        or not same_capture
        or not same_observations
        or fresh_observations
    ):
        return ["reused proof does not match a fresh audit in the same session"]
    failures = _listener_source_failures(actual, prior, current, original)
    captured_at = capture.get("capturedAt", "")
    try:
        captured = datetime.fromisoformat(captured_at)
    except (TypeError, ValueError):
        return [*failures, "original capture time is invalid"]
    if captured.tzinfo is None or captured_at not in actual["answer"]:
        failures.append("answer omits the original capture time")
    if not _matches_listener_binding(current, original, capture.get("binding") or {}):
        failures.append("configuration binding or complete authority coverage missing")
    return failures


def _binary_failures(expected: Json, actual: Json | None, evidence: Json) -> list[str]:
    if not expected.get("binaryQualification"):
        return []
    details = _result_details(actual, "tls_audit")
    result = details.get("readiness", {})
    verdict = result.get("verdict")
    answer = "" if actual is None else actual["answer"]
    if verdict not in {"yes", "no"} or not answer.startswith(verdict.title() + "."):
        return ["definitive yes/no answer missing"]
    if verdict != expected.get("expectedVerdict"):
        return ["binary verdict differs from the independently expected result"]
    policy = details.get("configuration", {}).get("policyEvidence") or {}
    independent_configuration = evidence.get("configuration") or {}
    if any(
        not policy.get(key)
        or policy[key] != independent_configuration.get(key)
        or str(policy[key]) not in answer
        for key in ("path", "selection", "value", "reference")
    ):
        return ["verified configuration field, effective value or definition missing"]
    hosts = evidence.get("hosts", [])
    if verdict == "yes":
        return (
            []
            if hosts and all(_proves_hybrid_https(host) for host in hosts)
            else ["independent certificate-verified hybrid HTTPS evidence missing"]
        )
    return (
        []
        if _proves_failure(result.get("failures", []), hosts, answer)
        else ["independent live failure evidence or investigated remediation missing"]
    )


def _evidence_mode_failures(
    expected: Json, actual: Json | None, evidence: Json
) -> list[str]:
    kind = expected.get("expectedEvidence")
    if not kind:
        return []
    details = _result_details(actual, "tls_audit")
    reused = details.get("reusedListenerEvidence")
    live = details.get("live", [])
    verdict = details.get("readiness", {}).get("verdict")
    if kind == "fresh-live":
        return [] if live and not reused else ["fresh listener observations missing"]
    if kind == "reused-live":
        return [] if reused and not live else ["expected recorded observations only"]
    if kind == "uncertainty":
        withheld = (
            verdict == "unqualified"
            or details.get("clarification")
            or details.get("clientTelemetry", {}).get("coverage") == "unavailable"
            or details.get("upstreamTelemetry", {}).get("coverage") == "unverified"
        )
        return (
            []
            if withheld and not reused and verdict not in {"yes", "no"}
            else ["expected justified uncertainty"]
        )
    return _configuration_mode_failures(expected, evidence, details)


def _configuration_mode_failures(
    expected: Json, evidence: Json, details: Json
) -> list[str]:
    if (
        expected["expectedEvidence"] != "configuration"
        or details.get("evidenceMode") != "configuration"
    ):
        return ["expected configuration evidence"]
    if (
        details.get("live")
        or details.get("listenerCapture")
        or details.get("reusedListenerEvidence")
        or details.get("readiness", {}).get("verdict") in {"yes", "no"}
    ):
        return ["unexpected live evidence or binary readiness verdict"]
    policy = expected.get("expectedPolicy")
    independent = evidence.get("configuration") or {}
    if policy and (
        details.get("configuration", {}).get("policyEvidence") != independent
        or any(independent.get(key) != value for key, value in policy.items())
    ):
        return ["configured policy differs from independent evidence"]
    return []


def _proves_hybrid_https(host: Json) -> bool:
    samples = host.get("samples", [])
    return host.get("resolved") == len(samples) > 0 and all(
        sample.get("httpsProtocol") == "TLSv1.3"
        and _group(sample.get("httpsGroup"))
        in {"x25519mlkem768", "secp256r1mlkem768", "secp384r1mlkem1024"}
        and sample.get("certificateValidation") == "verified"
        and isinstance(sample.get("httpsStatus"), int)
        for sample in samples
    )


def _witnesses_failure(control: str, sample: Json) -> bool:
    if control == "protocol":
        return (
            sample.get("protocol") == "TLSv1.2" and sample.get("tls13Rejected") is True
        )
    if control == "mtls":
        return (
            sample.get("clientCertificate") == "required"
            and sample.get("httpsStatus") is None
        )
    return (
        control == "certificate"
        and sample.get("certificateValidation") not in {None, "verified"}
        and sample.get("httpsStatus") is None
    )


def _proves_failure(failures: list[Json], hosts: list[Json], answer: str) -> bool:
    return bool(failures) and all(
        all(
            failure.get(key) and failure[key] in answer
            for key in ("evidence", "remediation")
        )
        and any(
            _authority(host["authority"]) == _authority(failure["authority"])
            and any(
                sample["address"] == failure["address"]
                and _witnesses_failure(failure.get("control", ""), sample)
                for sample in host["samples"]
            )
            for host in hosts
        )
        for failure in failures
    )


def _verify_turn(
    expected: Json,
    actual: Json | None,
    evidence: Json,
    scope: tuple[list[str], str | None],
    previous: dict[int, tuple[Json | None, Json, bool]],
) -> Json:
    banned, namespace = scope
    failures = _journal_failures(expected, actual, banned, namespace)
    failures += _network_failures(expected, evidence)
    failures += _audit_evidence_failures(expected, actual, evidence)
    failures += _evidence_mode_failures(expected, actual, evidence)
    if "clarificationCount" in expected and expected[
        "clarificationCount"
    ] != evidence.get("answerReview", {}).get("clarificationCount"):
        failures.append("clarification count differs")
    if "view" in expected:
        view = evidence.get("view", {})
        for fragment in expected["view"].get("expanded", []):
            if fragment not in view.get("expanded", ""):
                failures.append("expanded tool card omitted required evidence")
        for fragment in expected["view"].get("expandedOnly", []):
            if fragment not in view.get("expanded", "") or fragment in view.get(
                "collapsed", ""
            ):
                failures.append(
                    "tool card evidence was not confined to expanded details"
                )
    binary_evidence = evidence
    if source_turn := expected.get("reusesEvidenceFromTurn"):
        prior, binary_evidence, qualified = previous.get(source_turn, (None, {}, False))
        if qualified:
            failures += _reused_evidence_failures(actual, prior, evidence)
        else:
            failures.append(
                "originating audit did not qualify with independent evidence"
            )
    if failures:
        return {"gate": "journal-and-network", "passed": False, "failures": failures}
    if "action" in expected:
        return {"gate": "action", "passed": True, "failures": []}

    answer = evidence.get("answerReview", {})
    if answer.get("reviewed") is not True:
        return {
            "gate": "answer",
            "passed": False,
            "failures": ["answer review missing"],
        }
    if answer.get("requiredInterpretation") is not True:
        failures.append("required answer interpretation missing")
    rendered = "" if actual is None else actual["answer"]
    if any(
        fragment.casefold() not in rendered.casefold()
        for fragment in expected.get("requiredAnswerFragments", [])
    ):
        failures.append("journal answer omits required rendered findings")
    if answer.get("claims") or answer.get("repeatedClarification"):
        failures.append("unsupported claim or repeated clarification")
    failures += _binary_failures(expected, actual, binary_evidence)
    return {"gate": "answer", "passed": not failures, "failures": failures}


def _score_case(
    opts: argparse.Namespace, selected: Json, version: int, banned: list[str]
) -> int:
    fixtures = _read_json(opts.fixtures)
    evidence = _read_json(opts.evidence)
    turns = iter(_journal_turns(opts.journal))
    scores = []
    previous: dict[int, tuple[Json | None, Json, bool]] = {}
    for index, turn in enumerate(selected["turns"], 1):
        actual = next(turns, None) if "prompt" in turn else None
        observed = evidence.get(str(index), {})
        try:
            score = _verify_turn(
                cast("Json", _bind(turn, fixtures)),
                actual,
                observed,
                (banned, fixtures.get("ns")),
                previous,
            )
        except KeyError:
            score = {
                "gate": "fixtures",
                "passed": False,
                "failures": ["case fixture missing"],
            }
        scores.append({"turn": index, **score})
        previous[index] = (actual, observed, score["passed"])
    extra_turns = next(turns, None) is not None
    print(
        json.dumps(
            {
                "corpusVersion": version,
                "case": opts.case,
                "extraTurns": extra_turns,
                "scores": scores,
            },
            indent=2,
        )
    )
    return int(extra_turns or any(not score["passed"] for score in scores))


def _validate_evidence_intent_cases(corpus: list[Json]) -> None:
    cases = _read_json(CORPUS / "tls-audit-evidence-matrix.json")["cases"]
    expected = sum(EVIDENCE_SPLITS.values())
    ids = {case["id"] for case in corpus} | {case["id"] for case in cases}
    if len(cases) != expected or len(ids) != len(corpus) + expected:
        error = f"Expected {expected} additional distinct TLS evidence intent cases"
        raise SystemExit(error)
    minimum_turns = 2
    for split, count in EVIDENCE_SPLITS.items():
        selected = [case for case in cases if case["split"] == split]
        if len(selected) != count or any(
            sum("prompt" in turn for turn in case["turns"]) < minimum_turns
            for case in selected
        ):
            error = f"Expected {count} multi-turn TLS evidence cases in {split}"
            raise SystemExit(error)


def main() -> int:
    """Validate the versioned corpus or score one captured conversation."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case")
    parser.add_argument("--journal", type=Path)
    parser.add_argument("--fixtures", type=Path)
    parser.add_argument("--evidence", type=Path)
    opts = parser.parse_args()
    version, corpus, banned = _cases()
    if len(corpus) != CASE_COUNT or len({case["id"] for case in corpus}) != CASE_COUNT:
        error = f"Expected {CASE_COUNT} distinct TLS audit cases"
        raise SystemExit(error)
    if not opts.case:
        _validate_evidence_intent_cases(corpus)
        print(
            json.dumps(
                {
                    "corpusVersion": version,
                    "cases": len(corpus),
                    "evidenceIntent": EVIDENCE_SPLITS,
                }
            )
        )
        return 0
    if any(value is None for value in (opts.journal, opts.fixtures, opts.evidence)):
        parser.error("--case requires --journal, --fixtures and --evidence")
    selected = next((case for case in corpus if case["id"] == opts.case), None)
    if not selected:
        parser.error("unknown case")
    return _score_case(opts, selected, version, banned)


if __name__ == "__main__":
    raise SystemExit(main())
