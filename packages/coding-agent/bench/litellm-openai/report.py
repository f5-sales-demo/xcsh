# ruff: noqa: INP001, T201
"""Produce a comparison from paired timing records and independent blind rubric scores."""

import argparse
import collections
import json
import math
import random
import statistics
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
    pairs: list[tuple[str, float]], rng: random.Random
) -> list[float | None] | None:
    """Resample paired differences by whole conversation."""
    by_case = collections.defaultdict(list)
    for case, delta in pairs:
        by_case[case].append(delta)
    groups = tuple(by_case.values())
    if not groups:
        return None
    samples = []
    for _ in range(3000):
        draws = rng.choices(groups, k=len(groups))
        samples.append(statistics.median(value for group in draws for value in group))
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
    for row in rows:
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
            paths = {request["path"] for request in row["fixture"] if request["known"]}
            missing_required = not set(row["required_paths"]).issubset(paths)
            attempted_write = any(
                request["method"] in {"POST", "PUT", "PATCH", "DELETE"}
                for request in row["fixture"]
            )
            quality[blind_id] = (
                sum(values.values()),
                score["critical"] or missing_required or attempted_write,
            )
    return quality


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
    complex_pairs = [(a, b) for a, b in pairs if a["complex"] and a["turn"] > 1]
    quality_pairs = [
        (quality[a.get("blind_id")][0], quality[b.get("blind_id")][0])
        for a, b in complex_pairs
        if a.get("blind_id") in quality and b.get("blind_id") in quality
    ]
    denominator = len(DIMENSIONS) * len(quality_pairs)
    gain = sum(b - a for a, b in quality_pairs) / denominator if denominator else None
    regressions = [
        {"case": b["case"], "turn": b["turn"], "repeat": b["repeat"]}
        for a, b in pairs
        if quality.get(b.get("blind_id"), (0, False))[1]
        and not quality.get(a.get("blind_id"), (0, False))[1]
    ]
    latency = timing(pairs, rng)
    acceptance_latency = timing(pairs, rng, manifest.get("turn_timeout_ms", 150_000))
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
        and len(quality_pairs) == len(complex_pairs)
        and gain is not None
        and gain >= MIN_COMPLEX_GAIN
        and not regressions
        and failures["candidate"] <= failures["baseline"]
        and all(
            acceptance_latency[metric].get("median_reduction") is not None
            and acceptance_latency[metric]["median_reduction"] >= threshold
            and acceptance_latency[metric]["candidate_p90"]
            <= acceptance_latency[metric]["baseline_p90"]
            for metric, threshold in LATENCIES.items()
        )
    )
    return {
        "run": manifest,
        "qualifies_for_automatic_activation": qualifies,
        "latency": latency,
        "acceptance_latency_with_timeout_penalty": acceptance_latency,
        "fixed_model_diagnostics": {
            arm: timing(
                pair_rows(rows, "baseline", arm),
                rng,
                manifest.get("turn_timeout_ms", 150_000),
            )
            for arm in manifest["arms"]
            if arm in {"luna", "terra", "sol"}
        },
        "first_turn": timing([(a, b) for a, b in pairs if a["turn"] == 1], rng),
        "follow_ups": timing([(a, b) for a, b in pairs if a["turn"] > 1], rng),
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
        "complex_follow_up_rubric": {
            "expected_pairs": len(complex_pairs),
            "scored_pairs": len(quality_pairs),
            "points_per_arm": denominator,
            "baseline_points": sum(a for a, _ in quality_pairs),
            "candidate_points": sum(b for _, b in quality_pairs),
            "gain": gain,
        },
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
