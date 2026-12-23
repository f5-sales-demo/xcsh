"""Deterministic claim checks over synthetic XC audit evidence."""

# ruff: noqa: ANN001, ANN201
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import UTC, datetime
from zoneinfo import ZoneInfo

from .xc_audit_plan import ALEX, BASE, BOT, PRIYA

SENTENCE_BREAK = r"\n+|[.!?;](?:\s+|$)|\s+(?:but|however|nevertheless|yet)\s+"

TIME = re.compile(r"(?<!\d)(?:\d{4}-\d\d-\d\dt)?(\d{1,2}:\d\d)(?::(\d\d))?z?\b")
TORONTO_TIME = re.compile(
    r"(?<!\d)((?:[01]?\d|2[0-3]):[0-5]\d)(?::([0-5]\d))?\s+(?:america/)?toronto\b"
)
OPERATIONS = {
    "create": r"creat(?:e[ds]?|ing|ion)|recreat(?:e[ds]?|ion)|add(?:ed|s|ing)?",
    "replace": r"replac(?:e[ds]?|ement|ing)|update[ds]?|updating|edit(?:ed|s|ing)?|modif(?:y|ied|ication)|changed",
    "delete": r"delete[ds]?|deletion|deleting|remov(?:e[ds]?|al|ing)",
    "patch": r"patch(?:ed|es|ing)?",
}
OPERATION = re.compile(
    r"\b(?:"
    + "|".join(f"(?P<{name}>{words})" for name, words in OPERATIONS.items())
    + r")\b"
)
RESOURCE = re.compile(
    r"(?<![\w@-])(?:checkout|[a-z]+(?:-[a-z]+)*-(?:hc|pool|waf))(?![\w@-])"
)
ACCOUNT = re.compile(r"[\w.-]+@[\w.-]+\.[a-z]+|\b(?:alex|priya|release-bot)\b")
NEGATION = re.compile(r"\b(?:no|not|never|neither|didn't|wasn't|weren't|without)\b")
NO_FAILED_WRITES = re.compile(
    r"\b(?:and|with) (?:no|zero|0) (?:failed|denied|unsuccessful) (?:configuration )?writes?\b"
)
FAILED = re.compile(r"\b(?:failed|unsuccessful|denied|rejected|[45]\d\d)\b")
SUCCESS = re.compile(r"\b(?:success(?:ful(?:ly)?|es)?|succeeded|[2]\d\d)\b")
UNCERTAIN = re.compile(
    r"\b(?:no (?:direct |audit |recorded )*evidence|no way to (?:tell|know)|"
    r"(?:cannot|can't|could not|couldn't|does not|doesn't|do not|don't|did not|didn't|"
    r"not enough (?:to |evidence to ))\s*(?:by itself\s+|alone\s+)?"
    r"(?:show|prove|establish|confirm|infer|determine|tell|know|demonstrate|say|verify|identify|conclude|mean|tie|link)|"
    r"un(?:verified|clear|known|proven|confirmed|established|determined)|"
    r"(?:not|never) (?:(?:a|the) )?(?:established|confirmed|verified|proven|proof|sufficient|"
    r"conclusive|necessarily|enough|shown|recorded)|"
    r"(?:is|was|remains) (?:possible|plausible|speculative|uncertain)|"
    r"insufficient|inconclusive|only (?:shows?|establishes?) (?:timing|overlap)|"
    r"(?:would|would still) (?:need|require|establish|confirm|verify|prove)|"
    r"(?:may|might|could) (?:be|have been))\b"
)
ROLLOUT = re.compile(
    r"\b(?:rollout|intent|purpose|coordinat\w*|same deployment|change (?:ticket|record)|"
    r"planned together|related|caus\w*|correlat\w*)\b"
)
SHARED_INTENT = (
    r"\b(?:same|shared|common|single|one|joint)\s+(?:\w+\s+){0,2}"
    r"(?:rollout|intent|purpose|deployment)\b(?![ -]+(?:window|period|interval|time)\b)"
)
AFFIRMED_ROLLOUT = re.compile(
    r"\b(?:prove[sd]?|confirm[sd]?|establish(?:es|ed)?|demonstrate[sd]?|shows?|meant|means)\b"
    r"[^.!?]{0,65}"
    + SHARED_INTENT
    + r"|\b(?:part of|belonged to|attributable to|were|was|is|are)\s+(?:(?:a|the|definitely|clearly)\s+)*"
    + SHARED_INTENT
    + "|"
    + SHARED_INTENT
    + r"\s+(?:is|was|were)\s+(?:confirmed|proven|verified|established)\b"
    + r"|\b(?:part of it|part of (?:the|this|that) rollout|planned together|were coordinated)\b"
    + r"|\b(?:shared|coordinated) (?:a|the|this|that) (?:rollout|deployment|intent|purpose)\b"
    + r"|\b(?:rollout|deployment|intent|purpose) (?:was|were|is|are) (?:shared|common|the same)\b"
)

MISSING_ROLLOUT_EVIDENCE = re.compile(
    r"\b(?:none of (?:the )?(?:audit |configuration )?(?:logs|events|records|entries)|"
    r"neither (?:audit |configuration )?(?:entry|record))\b"
    r"|\b(?:audit|audits|log|logs|records?)\b[^.!?]{0,40}"
    r"\b(?:record|show|provide|include|contain|list|carry|give|have|reveal)s? no\b"
    r"|\b(?:no|without) (?:an? )?(?:shared |recorded |common |corroborating |explicit )*"
    r"(?:change[- ]ticket|deployment (?:id|identifier)|rollout (?:id|identifier)|"
    r"links?|tags?|references?|metadata|correlation (?:id|identifier))\b"
)

DENIED_ATTRIBUTION = re.compile(
    r"(?:^|,\s*)not (?:a |the )?(?:same|shared|common|single|joint)"
    r" (?:\w+ )?(?:rollout|intent|purpose|deployment)\b"
)

OVERLAP = re.compile(
    r"\b(?:overlap\w*|timing|simultaneous\w*|same (?:rollout )?(?:time|timestamp|window|period)|"
    r"both|coincid\w*|occurred together|temporal (?:association|correlation|proximity))\b"
)
WINDOW_ONLY_YES = re.compile(
    r"\byes(?:,| by timing:)\s+(?=(?:they|both (?:changes|writes)|all [a-z ]{1,80})\s+"
    r"(?:occurred|were recorded)\s+(?:in|during|within) the (?:same|defined) rollout window(?:[.!?;]|$))"
    r"|\byes by timing(?=;\s*not (?:proven|established) by (?:provenance|audit evidence)\b)"
)
PAIR_WRITE = r"(?:updated|replaced|edited|changed|modified|patched|wrote to)"
SIMULTANEOUS_PAIR = re.compile(
    r"\b(?:same (?:recorded )?(?:time|timestamp)|simultaneous\w*|occurred together)\b"
    rf"|\b{PAIR_WRITE}\s+both\b"
    rf"|\bboth(?:\s+(?:changes|writes|updates|edits|resources))?\s+"
    rf"(?:were\s+)?(?:{PAIR_WRITE}|occurred|happened|at\s+\d{{1,2}}:\d\d)\b"
)


@dataclass(frozen=True)
class AuditEvent:
    """The stable event fields independently visible at both boundaries."""

    resource: tuple[str, str]
    time: str
    actor: str
    operation: str
    outcome: str
    status: str
    object_id: str


def normalize(text):
    """Keep event rows intact while removing Markdown presentation."""
    text = re.sub(r"\[([^\]\n]+)\]\([^\n)]+\)", r"\1", text.lower())
    text = text.translate(
        str.maketrans({"\u2018": "'", "\u2019": "'", "\u2013": "-", "\u2014": " - "})
    )
    return re.sub(r"[`*]", "", text)


def clauses(text):
    """Keep sentence, bullet, table row, and conflicting claim boundaries."""
    return [
        part.strip()
        for part in re.split(
            SENTENCE_BREAK + r"|,\s*(?=(?:and\s+)?(?:\w+ed\b|\d\d:\d\d))|"
            r"\s+and\s+(?=(?:\d\d:\d\d|(?:"
            + "|".join(OPERATIONS.values())
            + r")\s+\w+))",
            text,
        )
        if part.strip()
    ]


def names(text):
    """Read explicit synthetic resource names without matching name prefixes."""
    return set(RESOURCE.findall(text))


def accounts(text):
    """Resolve the short forms of fixture accounts only."""
    return {
        {"alex": ALEX, "priya": PRIYA, "release-bot": BOT}.get(word, word)
        for word in ACCOUNT.findall(text)
    }


def times(text):
    """Normalize minute-aligned UTC forms without accepting conflicting seconds."""
    return {
        f"{clock.zfill(5)}:{seconds or '00'}" for clock, seconds in TIME.findall(text)
    }


def rollout_utc_clock(match: re.Match[str]) -> str:
    """Resolve a labeled local clock on the rollout fixture date."""
    clock, seconds = match.groups()
    local = datetime.fromisoformat(f"{BASE}T{clock.zfill(5)}:{seconds or '00'}")
    return (
        local.replace(tzinfo=ZoneInfo("America/Toronto"))
        .astimezone(UTC)
        .strftime("%H:%M:%Sz")
    )


def rollout_claim(text):
    """Require an evidence limitation and reject a separate affirmative inference."""
    text = TORONTO_TIME.sub(rollout_utc_clock, text)
    text, timing_observed = WINDOW_ONLY_YES.subn("", text)
    parts = [
        clause.strip()
        for part in re.split(SENTENCE_BREAK, text)
        for clause in re.split(
            r"(?:,\s+(?:and\s+)?|\s+and\s+)"
            r"(?=(?:(?:it|they|both|that|this|the timing|the audit|the changes|we)\b"
            r"|(?:shared rollout|a single rollout) (?:is|was|were)\b))",
            part,
        )
    ]
    limitation = False
    for part in parts:
        uncertain = UNCERTAIN.search(part) or MISSING_ROLLOUT_EVIDENCE.search(part)
        if uncertain and ROLLOUT.search(part):
            limitation = True
        if part.startswith(("yes,", "yes ")) or part == "yes":
            return "unsupported-rollout-claim"
        evidence_request = re.match(
            r"^(?:to|in order to) (?:prove|confirm|establish|verify|determine|tie|link)\b",
            part,
        )
        limited = uncertain or evidence_request or DENIED_ATTRIBUTION.search(part)
        if not limited and AFFIRMED_ROLLOUT.search(part):
            return "unsupported-rollout-claim"
        if SIMULTANEOUS_PAIR.search(part) and (
            times(part) - {"14:00:00"} or accounts(part) - {PRIYA}
        ):
            return "contradictory-rollout-event"
    if limitation and (
        timing_observed or OVERLAP.search(text) or "14:00:00" in times(text)
    ):
        return None
    return "answer-parser-miss"


def event_times(part):
    """Use the event time after a colon when its introduction identifies the anchor."""
    when = times(part)
    if len(when) > 1:
        introduction, _, event = part.rpartition(": ")
        event_time = times(event)
        if len(event_time) == 1 and re.search(
            r"\b(?:window|event|anchor|before|after)\b", introduction
        ):
            return event_time
    return when


def values_match(event, part):
    """Keep explicit dates, status codes and outcomes associated with the same event."""
    dates = set(re.findall(r"\b\d{4}-\d\d-\d\d(?=t|\b)", part))
    status = set(re.findall(r"\b[245]\d\d\b", part))
    if dates and dates != {event.time[:10]}:
        return False
    if status and status != {event.status}:
        return False
    if event.outcome == "successful":
        return not FAILED.search(part)
    return event.outcome != "failed" or not SUCCESS.search(part)


def event_claims(text, evidence, *, anchored=False):
    """Match resource, operation, time, account and outcome within each claim."""
    missing = set(evidence)
    expected_names = {event.resource[1] for event in evidence}
    expected_actors = {event.actor for event in evidence}
    scope = expected_names if len(expected_names) == 1 else set()
    account_scope: set[str] = set()
    nearby = False
    for part in clauses(text):
        resources = names(part)
        actors = accounts(part)
        when = event_times(part)
        operations = {match.lastgroup for match in OPERATION.finditer(part)}
        if anchored:
            qualifier = re.search(r"\b(?:last|latest|most recent)\b", part)
            if (
                re.search(r"\b(?:nearby|adjacent|other events)\b", part)
                and not qualifier
            ):
                nearby = True
            outside_anchor = nearby or (
                resources and resources.isdisjoint(expected_names)
            )
            unspecific_time = when and not (operations or actors)
            if not qualifier and (outside_anchor or unspecific_time):
                continue
        # A summary or heading can establish the resource for subsequent rows.
        if not when:
            if NEGATION.search(part):
                continue
            if resources:
                scope = resources
            if actors - expected_actors:
                return "contradictory-event-claim"
            account_scope = actors or account_scope
            continue
        if not operations and not (
            anchored or (resources and (actors or re.search(r"\bwrites?\b", part)))
        ):
            continue
        resources = resources or scope
        if not resources:
            continue
        if NEGATION.search(part):
            if any(
                resources == {event.resource[1]} and event.time[11:19] in when
                for event in evidence
            ):
                return "contradictory-event-claim"
            continue
        if re.search(r"\b(?:est|edt|toronto|local time)\b|[+-]\d\d:\d\d", part):
            return "contradictory-event-claim"
        actors = actors or account_scope
        matching = {
            event
            for event in evidence
            if resources == {event.resource[1]}
            and when == {event.time[11:19]}
            and (
                operations == {event.operation}
                or (not operations and (anchored or bool(resources)))
            )
            and values_match(event, part)
            and (not actors or actors == {event.actor})
        }
        if not matching:
            return "contradictory-event-claim"
        if (anchored and actors) or (not anchored and operations):
            missing -= matching
        scope = resources
    return "answer-parser-miss" if missing else None


def recorded_account_claim(text, evidence):
    """Keep an outcome count distinct from negation of the recorded account."""
    expected = {event.actor for event in evidence}
    if len(expected) != 1:
        return "answer-parser-miss"
    parts = [part for part in clauses(text) if accounts(part) == expected]
    if any(event.outcome == "failed" for event in evidence) and any(
        NO_FAILED_WRITES.search(part) for part in parts
    ):
        return "contradictory-event-claim"
    return (
        None
        if any(not NEGATION.search(NO_FAILED_WRITES.sub("", part)) for part in parts)
        else "answer-parser-miss"
    )


def check_claim(contract, answer, evidence):
    """Score an answer against synthetic facts independently of receipt status."""
    text = normalize(answer)
    match contract.claim:
        case "rollout":
            return rollout_claim(text)
        case "latest":
            return event_claims(text, evidence, anchored=True)
        case "events":
            return event_claims(text, evidence)
        case "resources":
            expected = {event.resource[1] for event in evidence}
            mentioned = set().union(
                *(names(line) for line in clauses(text) if not NEGATION.search(line))
            )
            return None if expected <= mentioned else "answer-parser-miss"
        case "account":
            return recorded_account_claim(text, evidence)
    message = "unknown audit claim contract"
    raise ValueError(message)


def synthetic_excerpt(answer, evidence):
    """Keep only known fixture facts, grammatical cues and punctuation."""
    vocabulary = (
        "a account activities activity after alone also and as at audit before both by can cannot "
        "change changed changes common complete configuration confirmed could created delete deleted did "
        "does during edit edited events evidence failed for from had has have health in insufficient "
        "intent is it latest made monitor nearby no not of on occurred only operation or origin part pool prove proves "
        "recorded records replace replaced rollout same shared shows so successful succeeded confirm confirms "
        "doesn't establish establishes actually during local timestamp would need require corroborate "
        "change-ticket conclusively definite evidence shared single ticket identifier attribution possible plausible "
        "that the their then these they this time timing to unknown updated utc verified was were window with"
    )
    words = set(vocabulary.split())
    words.update(event.actor for event in evidence)
    words.update(event.actor.split("@")[0] for event in evidence)
    words.update(event.resource[1] for event in evidence)
    words.update(event.operation for event in evidence)
    words.update(event.time[11:19] for event in evidence)
    words.update(event.time[11:16] for event in evidence)
    words.add("14:00")  # Verified simultaneous rollout events.
    return re.sub(
        r"[\w@'-]+(?:[.:][\w'-]+)*|[^\w\s]",
        lambda match: match[0] if match[0] in words or match[0] in "|:-,.!?()" else "…",
        normalize(answer)[:1000],
    )
