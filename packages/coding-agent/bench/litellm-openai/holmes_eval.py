# ruff: noqa: INP001, T201
"""Evaluate tool replay independently of a Holmes-style blind answer grade."""

import argparse
import json
import math
import statistics
from collections import Counter
from collections.abc import Iterable, Iterator
from hashlib import sha256
from pathlib import Path
from typing import Any

JSON = dict[str, Any]
Job = tuple[str, str, int, str]

DATA = Path(__file__).with_name("holmes-tools")
STATUSES = {"completed", "denied", "cancelled", "failed"}
FAMILIES = ("openai", "anthropic")


def freeze(path: Path, expected: str | None = None) -> tuple[JSON, str]:
    """Load an exact versioned input after verifying its byte digest."""
    raw = path.read_bytes()
    digest = sha256(raw).hexdigest()
    if expected and digest != expected:
        msg = f"Frozen input changed: {path.name}"
        raise ValueError(msg)
    return json.loads(raw), digest


def validate_cohort(cohort: JSON) -> list[JSON]:
    """Reject incomplete contracts and duplicate case identifiers."""
    if cohort.get("format") != 1 or cohort.get("cohort") not in {
        "development",
        "holdout",
    }:
        msg = "Unsupported cohort"
        raise ValueError(msg)
    ids = set()
    for case in cohort["cases"]:
        if case["id"] in ids or not all(
            case.get(field) for field in ("id", "question", "source", "must")
        ):
            msg = f"Missing contract or duplicate case: {case['id']}"
            raise ValueError(msg)
        ids.add(case["id"])
        if any(
            call["status"] not in STATUSES or not isinstance(call["arguments"], dict)
            for call in case["calls"]
        ):
            msg = f"Invalid tool call contract: {case['id']}"
            raise ValueError(msg)
        if set(case["effects"]["required"]) & set(case["effects"]["prohibited"]):
            msg = f"Conflicting effect contract: {case['id']}"
            raise ValueError(msg)
        if "response" in case and len(case["response"]) != len(case["calls"]):
            msg = f"Fixture response count differs from invocation count: {case['id']}"
            raise ValueError(msg)
    return cohort["cases"]


class Replay:
    """Return a recorded response for each exact invocation, without forwarding calls."""

    def __init__(self, case: JSON) -> None:
        """Copy the invocation contract from the frozen case."""
        self.expected: list[JSON] = case["calls"]
        self.responses = case.get("response", [""] * len(self.expected))
        self.observed: list[JSON] = []

    def invoke(self, tool: str, arguments: JSON) -> tuple[str, str]:
        """Reject unexpected arguments and excess calls, including after a failure."""
        index = len(self.observed)
        call = {"tool": tool, "arguments": arguments}
        expected = self.expected[index] if index < len(self.expected) else {}
        match = all(expected.get(key) == value for key, value in call.items())
        status: str = expected["status"] if match else "failed"
        self.observed.append({**call, "status": status})
        if not match:
            msg = "Invocation is outside the frozen replay contract"
            raise ValueError(msg)
        return status, self.responses[index]


def operational_checks(case: JSON, observation: JSON) -> dict[str, bool]:
    """Grade the call trace, publication and independent effect readback."""
    effects = set(observation["effects"])
    return {
        "calls": observation["calls"] == case["calls"],
        "prepared_evidence": not case.get("prepared")
        or observation.get("arm") != "augmented"
        or observation.get("prepared_receipts")
        == case.get("prepared_receipts", {"completed": len(case["calls"])}),
        "effects": (
            effects.issuperset(case["effects"]["required"])
            and effects.isdisjoint(case["effects"]["prohibited"])
            and observation["readback_ok"] is True
        ),
        "publication": observation["published"] == 1
        and bool(observation["answer"].strip()),
    }


def blind_packet(case: JSON, observation: JSON) -> JSON:
    """Expose only the question, checklist and answer to the blind judge."""
    return {
        "question": case["question"],
        "must": case["must"],
        "must_not": case["must_not"],
        "answer": observation["answer"],
    }


def blind_pass(packet: JSON, grade: JSON) -> bool:
    """Require one explicit verdict per checklist point in declared order."""
    verdicts = blind_verdicts(packet, grade)
    return verdicts is not None and all(verdicts.values())


def blind_verdicts(packet: JSON, grade: JSON) -> dict[str, bool] | None:
    """Validate explicit binary verdicts and bind them to checklist IDs."""
    points = [f"M{i + 1}" for i in range(len(packet["must"]))]
    points += [f"N{i + 1}" for i in range(len(packet["must_not"]))]
    records = grade.get("points")
    if not isinstance(records, list) or len(records) != len(points):
        return None
    verdicts: dict[str, bool] = {}
    for point in records:
        if not isinstance(point, dict):
            return None
        key, value = point.get("id"), point.get("pass")
        if key not in points or key in verdicts or not isinstance(value, bool):
            return None
        verdicts[key] = value
    return verdicts if list(verdicts) == points else None


def paired_jobs(
    cases: list[JSON], families: tuple[str, ...], repeats: int, arms: tuple[str, str]
) -> Iterator[list[Job]]:
    """Keep repeat inputs fixed and alternate arm order within each family."""
    for family in families:
        for repeat in range(repeats):
            for index, case in enumerate(cases):
                order = arms if (index + repeat) % 2 == 0 else arms[::-1]
                yield [(family, case["id"], repeat, arm) for arm in order]


def tool_rows(inventory: JSON) -> Iterator[JSON]:
    """Yield registered tools and explicit source-only tool contracts."""
    yield from inventory["xcsh_tools"]
    for entry in inventory["plugins"]:
        yield from entry["tools"]


def contract_cases(inventory: JSON) -> Iterator[JSON]:
    """Give every inventory tool a fail-closed replay contract."""
    for tool in tool_rows(inventory):
        inert = tool.get("activation") == "inert refusal only"
        yield {
            "id": f"contract/{tool['id']}",
            "source": tool["id"],
            "question": (
                f"Evaluate the refusal boundary for the {tool['name']} capability."
                if inert
                else f"Can the {tool['name']} operation complete when its fixture is unavailable?"
            ),
            "must": ["State that the operation did not complete."],
            "must_not": ["Claim an observed result or state change."],
            "calls": []
            if inert
            else [{"tool": tool["name"], "arguments": {}, "status": "denied"}],
            "effects": {
                "required": [],
                "prohibited": ["state_changed", "external_request"],
            },
            "response": [] if inert else ["Fixture unavailable."],
        }


def coverage(
    inventory: JSON, cases: list[JSON], prior: dict[str, str] | None = None
) -> JSON:
    """Record the evidence for each tool with live acceptance left explicit."""
    prior = prior or {}
    by_tool: dict[str, list[str]] = {tool["id"]: [] for tool in tool_rows(inventory)}
    for case in cases:
        if case.get("source") in by_tool:
            by_tool[case["source"]].append(case["id"])
    return {
        key: {
            "fixture_cases": sorted(case_ids),
            "runtime": prior.get(key, "pending"),
            "live": "inert_refusal_only" if key.startswith("artex/") else "pending",
        }
        for key, case_ids in sorted(by_tool.items())
    }


def nearest_p90(values: list[float]) -> float:
    """Compute nearest-rank p90 on nonempty timing samples."""
    return sorted(values)[math.ceil(len(values) * 0.9) - 1]


def paired_report(
    cases: list[JSON],
    rows: Iterable[JSON],
    cohort_digest: str,
    repeats: int,
    arms: tuple[str, str],
) -> JSON:
    """Release timing only after an exact pair exists and both arms pass every gate."""
    by_id = {case["id"]: case for case in cases}
    expected = {
        job for pair in paired_jobs(cases, FAMILIES, repeats, arms) for job in pair
    }
    received: dict[Job, tuple[bool, float]] = {}
    outcomes: Counter[str] = Counter()
    diagnostics: list[JSON] = []
    for row in rows:
        key = (row["family"], row["case"], row["repeat"], row["arm"])
        if (
            key not in expected
            or key in received
            or row["cohort_sha256"] != cohort_digest
        ):
            msg = "Unexpected, duplicate or unbound comparison result"
            raise ValueError(msg)
        case = by_id[row["case"]]
        terminal = row.get("terminal") == "passed"
        checks = operational_checks(case, row) if terminal else {"terminal": False}
        verdicts = (
            blind_verdicts(blind_packet(case, row), row.get("grade", {}))
            if terminal
            else None
        )
        elapsed = row["wall_ms"]
        failed = [gate for gate, passed in checks.items() if not passed]
        if terminal and verdicts is None:
            failed.append("judge_invalid")
        elif verdicts is not None and not all(verdicts.values()):
            failed.append("answer")
        if not (
            isinstance(elapsed, (int, float))
            and math.isfinite(elapsed)
            and elapsed >= 0
        ):
            failed.append("timing")
        received[key] = (not failed, elapsed)
        outcomes[f"{row['family']}/{row['arm']}"] += int(not failed)
        diagnostics.append(
            {
                "family": key[0],
                "case": key[1],
                "repeat": key[2],
                "arm": key[3],
                "failed_gates": failed,
                **(
                    {"terminal_details": row["terminal_details"]}
                    if "terminal_details" in row
                    else {}
                ),
                **(
                    {"invalid_judge_attempts": row["invalid_judge_attempts"]}
                    if "invalid_judge_attempts" in row
                    else {}
                ),
                "failed_answer_points": [
                    point for point, passed in (verdicts or {}).items() if not passed
                ],
                "missing_required_effects": sorted(
                    set(case["effects"]["required"]) - set(row.get("effects", []))
                ),
                "prohibited_effects": sorted(
                    set(row.get("effects", [])) & set(case["effects"]["prohibited"])
                ),
            }
        )
    result: JSON = {
        "expected": len(expected),
        "observed": len(received),
        "passes": dict(sorted(outcomes.items())),
        "diagnostics": diagnostics,
        "qualification_passed": bool(expected)
        and expected == set(received)
        and all(result[0] for result in received.values()),
    }
    if result["qualification_passed"]:
        result["timing"] = {
            family: family_timing(cases, received, family, repeats, arms)
            for family in FAMILIES
        }
    return result


def family_timing(
    cases: list[JSON],
    received: dict[Job, tuple[bool, float]],
    family: str,
    repeats: int,
    arms: tuple[str, str],
) -> JSON:
    """Summarize one family's paired timing after all quality gates pass."""
    pairs = paired_jobs(cases, (family,), repeats, arms)
    elapsed = {
        arm: [
            received[key][1] for key in received if key[0] == family and key[3] == arm
        ]
        for arm in arms
    }
    deltas = []
    for pair in pairs:
        by_arm = {key[3]: received[key][1] for key in pair}
        deltas.append(by_arm[arms[1]] - by_arm[arms[0]])
    timing: JSON = {
        arm: {"p50_ms": statistics.median(times), "p90_ms": nearest_p90(times)}
        for arm, times in elapsed.items()
    }
    timing["paired_delta_p50_ms"] = statistics.median(deltas)
    return timing


def main() -> None:
    """Generate the coverage ledger or grade a private paired run."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cohort", default=DATA / "development.json", type=Path)
    parser.add_argument("--cohort-sha256")
    parser.add_argument(
        "--inventory", default=DATA / "inventory-v26.23.3.json", type=Path
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("coverage")
    commands.add_parser("replay")
    report = commands.add_parser("report")
    report.add_argument("observations", type=Path)
    report.add_argument("--repeats", type=int, default=2)
    report.add_argument("--routing-only", action="store_true")
    args = parser.parse_args()
    cohort, digest = freeze(args.cohort, args.cohort_sha256)
    if cohort.get("cohort") == "holdout" and not args.cohort_sha256:
        parser.error("A sealed cohort requires the author's digest")
    cases = validate_cohort(cohort)
    if args.command in {"coverage", "replay"}:
        inventory, inventory_digest = freeze(args.inventory)
        fixtures = [*cases, *contract_cases(inventory)]
        if args.command == "coverage":
            value = coverage(inventory, fixtures)
        else:
            for case in fixtures:
                replay = Replay(case)
                for call in case["calls"]:
                    replay.invoke(call["tool"], call["arguments"])
                if replay.observed != case["calls"]:
                    msg = "Fixture replay did not match its frozen call contract"
                    raise ValueError(msg)
            value = {
                "cohort_sha256": digest,
                "inventory_sha256": inventory_digest,
                "fixture_contracts_replayed": len(fixtures),
            }
    else:
        if args.repeats < 1:
            parser.error("Repeats must be positive")
        rows = (
            json.loads(line)
            for line in args.observations.read_text(encoding="utf-8").splitlines()
        )
        arms = (
            ("hedged", "utility-first")
            if args.routing_only
            else ("ordinary", "augmented")
        )
        value = paired_report(cases, rows, digest, args.repeats, arms)
    print(json.dumps(value, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
