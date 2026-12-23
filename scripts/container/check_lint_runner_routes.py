"""Validate the exact runner routes in the managed Super-Linter wrapper."""

from pathlib import Path

import yaml

WORKFLOW = Path(".github/workflows/super-linter.yml")
LINKED_ISSUE_ROUTE = (
    "${{ github.repository == 'f5-sales-demo/xcsh' && "
    "'ubuntu-latest' || 'managed-socketless' }}"
)
RUNNER_INPUTS = (
    (
        "socketless_runner_label",
        "${{ github.repository == 'f5-sales-demo/xcsh' && "
        "'xcsh-socketless' || 'managed-socketless' }}",
    ),
    (
        "container_build_runner_label",
        "${{ github.repository == 'f5-sales-demo/xcsh' && "
        "'xcsh-container-build' || 'managed-container-build' }}",
    ),
)


def route_errors(path: Path) -> list[str]:
    """Compare parsed runner expressions at their required job paths."""
    jobs = yaml.safe_load(path.read_text(encoding="utf-8"))["jobs"]
    routes: list[tuple[tuple[str, ...], str]] = [
        (("linked-issue", "runs-on"), LINKED_ISSUE_ROUTE),
    ]
    routes.extend(
        ((job, "with", field), expected)
        for job in ("lint", "lint-xcsh")
        for field, expected in RUNNER_INPUTS
    )
    errors = []
    for route, expected in routes:
        value = jobs
        for field in route:
            value = value.get(field) if isinstance(value, dict) else None
        if value != expected:
            errors.append(f"jobs.{'.'.join(route)} must use {expected}")
    return errors


def main() -> None:
    """Report workflow route mismatches to the container smoke check."""
    try:
        errors = route_errors(WORKFLOW)
    except (KeyError, OSError, TypeError, yaml.YAMLError) as error:
        errors = [str(error)]
    if errors:
        message = "\n".join(f"ERROR: {WORKFLOW}: {error}" for error in errors)
        raise SystemExit(message)


if __name__ == "__main__":
    main()
