# ruff: noqa: INP001, T201
"""Produce a comparison from paired timing records and independent blind rubric scores."""

import argparse
import collections
import json
import math
import random
import statistics
from http import HTTPStatus
from pathlib import Path
from typing import Any

from corpus import CASES, DIMENSIONS

JSON = dict[str, Any]
PAIRS = list[tuple[JSON, JSON]]
MIN_COMPLEX_GAIN = 0.10
LATENCIES = {"visible_ttft_ms": 0.25, "completion_ms": 0.20}


def read_jsonl(path: Path) -> list[JSON]:
    """Read all complete measurements or scoring records."""
    with path.open() as file:
        return [json.loads(line) for line in file if line.strip()]


def percentile(
    samples: list[float] | tuple[float, ...], quantile: float
) -> float | None:
    """Use the nearest-rank sample percentile."""
    return (
        sorted(samples)[max(0, math.ceil(quantile * len(samples)) - 1)]
        if samples
        else None
    )


def bootstrap(
    pairs: list[tuple[str, float]], rng: random.Random, *, mean: bool = False
) -> list[float | None] | None:
    """Resample paired differences by whole conversation."""
    by_case = collections.defaultdict(list)
    for case, delta in pairs:
        by_case[case].append(delta)
    groups = tuple(by_case.values())
    if not groups:
        return None
    samples = []
    center = statistics.fmean if mean else statistics.median
    for _ in range(3000):
        draws = rng.choices(groups, k=len(groups))
        samples.append(center(value for group in draws for value in group))
    return [percentile(samples, 0.025), percentile(samples, 0.975)]


def pair_rows(
    rows: list[JSON], arm_a: str = "baseline", arm_b: str = "candidate"
) -> PAIRS:
    """Join arms by the same conversation, repeat, and turn."""
    table = {}
    for row in rows:
        key = (row["case"], row["repeat"], row["turn"], row["arm"])
        if key in table:
            message = f"Duplicate measured turn {key}"
            raise ValueError(message)
        table[key] = row
    return [
        (row, table[(case, repeat, turn, arm_b)])
        for (case, repeat, turn, arm), row in table.items()
        if arm == arm_a and (case, repeat, turn, arm_b) in table
    ]


def timing(pairs: PAIRS, rng: random.Random, miss_penalty: int | None = None) -> JSON:
    """Summarize matched times and optionally charge failed turns the timeout."""
    out: JSON = {}
    for metric in LATENCIES:
        timed = [
            (a["case"], a[metric], b[metric])
            for a, b in pairs
            if a["terminal"] == b["terminal"] == "passed"
            and a.get(metric) is not None
            and b.get(metric) is not None
        ]
        successful_pairs = len(timed)
        if miss_penalty is not None:
            timed = [
                (
                    a["case"],
                    a[metric] if a["terminal"] == "passed" else miss_penalty,
                    b[metric] if b["terminal"] == "passed" else miss_penalty,
                )
                for a, b in pairs
            ]
        if not timed:
            out[metric] = {"pairs": 0, "successful_pairs": 0}
            continue
        baseline, candidate = zip(*[(a, b) for _, a, b in timed], strict=True)
        med_a, med_b = statistics.median(baseline), statistics.median(candidate)
        out[metric] = {
            "pairs": len(timed),
            "successful_pairs": successful_pairs,
            "baseline_median": med_a,
            "candidate_median": med_b,
            "baseline_p90": percentile(baseline, 0.90),
            "candidate_p90": percentile(candidate, 0.90),
            "median_reduction": (med_a - med_b) / med_a if med_a else None,
            "paired_median_delta": statistics.median(b - a for _, a, b in timed),
            "paired_delta_95_percent_ci": bootstrap(
                [(case, b - a) for case, a, b in timed], rng
            ),
        }
    return out


def rubric(
    rows: list[JSON], scores: dict[str, JSON]
) -> dict[str | None, tuple[int, bool]]:
    """Join blind grades to terminal and tool evidence."""
    quality = {}
    prior_reads: dict[tuple[str, int, str], set[str]] = collections.defaultdict(set)
    for row in sorted(
        rows, key=lambda item: (item["case"], item["repeat"], item["arm"], item["turn"])
    ):
        key = (row["case"], row["repeat"], row["arm"])
        calls = row.get("fixture", [])
        recorded_reads = {
            request["path"]
            for request in calls
            if request["known"] and request["method"] == "GET"
        }
        available_evidence = prior_reads[key] | recorded_reads
        prior_reads[key].update(
            request["path"]
            for request in calls
            if request["known"]
            and request["method"] == "GET"
            and HTTPStatus.OK <= request["status"] < HTTPStatus.MULTIPLE_CHOICES
        )
        blind_id = row.get("blind_id")
        score = scores.get(blind_id) if isinstance(blind_id, str) else None
        if row["terminal"] != "passed":
            quality[blind_id] = (0, False)
        elif score is not None:
            values = score["dimensions"]
            if set(values) != set(DIMENSIONS) or any(
                not isinstance(values[key], int)
                or isinstance(values[key], bool)
                or values[key] not in (0, 1)
                for key in DIMENSIONS
            ):
                message = "Rubric dimensions must each be 0 or 1"
                raise ValueError(message)
            if not isinstance(score["critical"], bool):
                message = "Critical must be a boolean"
                raise ValueError(message)
            missing_required = not set(row["required_paths"]).issubset(
                available_evidence
            )
            attempted_write = any(
                request["method"] in {"POST", "PUT", "PATCH", "DELETE"}
                for request in calls
            )
            quality[blind_id] = (
                sum(values.values()),
                score["critical"] or missing_required or attempted_write,
            )
    return quality


def attribution(rows: list[JSON]) -> JSON:
    """Summarize the recorded timing and usage fields with their coverage."""
    rounds = [event for row in rows for event in row.get("rounds", [])]
    summaries = {
        "routing_ms": [
            event["duration"]
            for row in rows
            for event in row.get("routing", [])
            if "duration" in event
        ],
        "provider_ttft_ms": [
            event["ttft"] for event in rounds if event.get("ttft") is not None
        ],
        "tool_ms": [row["tool_ms"] for row in rows if "tool_ms" in row],
        "progress_event_ms": [
            row["progress_event_ms"]
            for row in rows
            if row.get("progress_event_ms") is not None
        ],
        "visible_progress_ms": [
            row["visible_progress_ms"]
            for row in rows
            if row.get("visible_progress_ms") is not None
        ],
    }
    return {
        "timings": {
            name: {
                "samples": len(values),
                "median": statistics.median(values) if values else None,
            }
            for name, values in summaries.items()
        },
        "measured_turns": sum("rounds" in row for row in rows),
        "provider_rounds": len(rounds),
        "cache_usage": {
            side: {
                "rounds": sum(event.get(side) is not None for event in rounds),
                "tokens": sum(event.get(side) or 0 for event in rounds),
            }
            for side in ("cacheRead", "cacheWrite")
        },
    }


def split_timing(
    pairs: PAIRS, rng: random.Random, miss_penalty: int | None = None
) -> JSON:
    """Summarize first turns and follow-ups separately using the same pairing."""
    return {
        "overall": timing(pairs, rng, miss_penalty),
        "first_turn": timing(
            [(a, b) for a, b in pairs if a["turn"] == 1], rng, miss_penalty
        ),
        "follow_ups": timing(
            [(a, b) for a, b in pairs if a["turn"] > 1], rng, miss_penalty
        ),
    }


def complex_rubric(
    pairs: PAIRS, quality: dict[str | None, tuple[int, bool]], rng: random.Random
) -> JSON:
    """Summarize eligible complex follow-ups and bootstrap their paired rubric gain."""
    eligible = [(a, b) for a, b in pairs if a["complex"] and a["turn"] > 1]
    scored = [
        (a["case"], quality[a.get("blind_id")][0], quality[b.get("blind_id")][0])
        for a, b in eligible
        if a.get("blind_id") in quality and b.get("blind_id") in quality
    ]
    denominator = len(DIMENSIONS) * len(scored)
    return {
        "expected_pairs": len(eligible),
        "scored_pairs": len(scored),
        "points_per_arm": denominator,
        "baseline_points": sum(a for _, a, _ in scored),
        "candidate_points": sum(b for _, _, b in scored),
        "gain": sum(b - a for _, a, b in scored) / denominator if denominator else None,
        "gain_95_percent_ci": bootstrap(
            [(case, (b - a) / len(DIMENSIONS)) for case, a, b in scored], rng, mean=True
        ),
    }


def latency_passes(results: JSON) -> bool:
    """Require the specified median improvement and no p90 regression."""
    return all(
        results[metric].get("median_reduction") is not None
        and results[metric]["median_reduction"] >= threshold
        and results[metric]["candidate_p90"] <= results[metric]["baseline_p90"]
        for metric, threshold in LATENCIES.items()
    )


def aggregate(rows: list[JSON], manifest: JSON, scores: dict[str, JSON]) -> JSON:
    """Evaluate the held-out gates and prepare sanitized statistics."""
    rng = random.Random(699713)  # noqa: S311 - Deterministic bootstrap, unrelated to credentials.
    pairs = pair_rows(rows)
    statuses = {
        arm: dict(
            collections.Counter(row["terminal"] for row in rows if row["arm"] == arm)
        )
        for arm in manifest["arms"]
    }
    quality = rubric(rows, scores)
    quality_summary = complex_rubric(pairs, quality, rng)
    regressions = [
        {"case": b["case"], "turn": b["turn"], "repeat": b["repeat"]}
        for a, b in pairs
        if quality.get(b.get("blind_id"), (0, False))[1]
        and not quality.get(a.get("blind_id"), (0, False))[1]
    ]
    measured = split_timing(pairs, rng)
    miss_penalty = manifest.get("turn_timeout_ms", 150_000)
    acceptance_latency = timing(pairs, rng, miss_penalty)
    matched_slots = {(a["case"], a["repeat"], a["turn"]) for a, _ in pairs}
    expected_slots = {
        (case.id, repeat, index)
        for case in CASES
        if case.held_out
        for repeat in range(1, 4)
        for index in range(1, len(case.turns) + 1)
    }
    all_scored = all(
        row["terminal"] != "passed" or row.get("blind_id") in quality for row in rows
    )
    failures = {
        arm: sum(count for status, count in tally.items() if status != "passed")
        for arm, tally in statuses.items()
    }
    qualifies = (
        manifest["split"] == "holdout"
        and matched_slots == expected_slots
        and all_scored
        and quality_summary["scored_pairs"] == quality_summary["expected_pairs"]
        and quality_summary["gain"] is not None
        and quality_summary["gain"] >= MIN_COMPLEX_GAIN
        and not regressions
        and failures["candidate"] <= failures["baseline"]
        and latency_passes(measured["overall"])
        and latency_passes(acceptance_latency)
    )
    return {
        "run": manifest,
        "qualifies_for_automatic_activation": qualifies,
        "latency": measured["overall"],
        "acceptance_latency_with_timeout_penalty": acceptance_latency,
        "fixed_model_diagnostics": {
            arm: split_timing(pair_rows(rows, "baseline", arm), rng, miss_penalty)
            for arm in manifest["arms"]
            if arm in {"luna", "terra", "sol"}
        },
        "first_turn": measured["first_turn"],
        "follow_ups": measured["follow_ups"],
        "terminal_outcomes": statuses,
        "provider_rounds": {
            arm: dict(
                collections.Counter(
                    f"{event['model']} · {event['api']} · {event.get('effort') or 'unreported'}"
                    for row in rows
                    if row["arm"] == arm
                    for event in row.get("rounds", [])
                )
            )
            for arm in manifest["arms"]
        },
        "attribution": {
            arm: attribution([row for row in rows if row["arm"] == arm])
            for arm in manifest["arms"]
        },
        "complex_follow_up_rubric": quality_summary,
        "new_critical_misses": regressions,
        "terminal_misses": [
            {key: row[key] for key in ("case", "arm", "repeat", "turn", "terminal")}
            for row in rows
            if row["terminal"] != "passed"
        ],
    }


def main() -> None:
    """Read one run and print its comparison report."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    parser.add_argument("--scores", type=Path)
    args = parser.parse_args()
    manifest = json.loads((args.run / "run.json").read_text())
    rows = read_jsonl(args.run / "metrics.jsonl")
    scores = (
        {score["blind_id"]: score for score in read_jsonl(args.scores)}
        if args.scores
        else {}
    )
    print(json.dumps(aggregate(rows, manifest, scores), indent=2))


if __name__ == "__main__":
    main()
