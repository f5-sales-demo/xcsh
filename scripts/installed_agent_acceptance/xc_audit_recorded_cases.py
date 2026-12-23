"""Prompts and claim contracts for the recorded-evidence audit turns."""

from dataclasses import replace

from .xc_audit_plan import (
    ALEX,
    FIFTEEN,
    MONITOR,
    POOL,
    AuditContract,
    activity,
    latest,
    narrow,
    reply,
)

# The scripted replies use fixture facts to exercise the same claim checks as LiteLLM.
# The frozen case 09 still uses its original plan above and its sealed prompts.
RECORDED_TURNS = {
    "08": (
        replace(
            activity("checkout-pool", resources=narrow(POOL, MONITOR)),
            prompt=(
                "Show one configuration audit timeline for changes to checkout-pool or "
                "checkout-hc during the rollout."
            ),
            answer="The audit timeline includes checkout-pool and checkout-hc.",
            contract=AuditContract("resources"),
        ),
        replace(
            reply(
                "Priya updated both at 14:00 UTC. There is no audit evidence of shared rollout intent."
            ),
            prompt="Were those changes part of the same rollout? Use the evidence you already found.",
            contract=AuditContract("rollout", prior=1),
        ),
    ),
    "09": (
        replace(
            latest(),
            prompt="Who made the latest successful change to checkout-hc? Include the UTC timestamp.",
            answer="Alex updated checkout-hc at 14:10 UTC.",
            contract=AuditContract("latest"),
        ),
        replace(
            activity(ALEX, actors=[ALEX], window=FIFTEEN),
            prompt=(
                "What did that account change 15 minutes before and after the 14:10 UTC event? "
                "List the resources, operations and UTC times."
            ),
            answer="Alex updated checkout-hc at 14:10 UTC and updated unrelated-hc at 14:06 UTC.",
            contract=AuditContract("events", prior=1, equivalent_outcomes=True),
        ),
        replace(
            activity(
                ALEX, actors=[ALEX], resources=narrow(MONITOR, POOL), window=FIFTEEN
            ),
            prompt=(
                "Rerun that exact account and window with a new resource filter for checkout-hc "
                "or checkout-pool only. List the resources, operations and UTC times."
            ),
            answer="Alex updated checkout-hc at 14:10 UTC.",
            contract=AuditContract(
                "events", prior=2, equivalent_outcomes=True, same_window=True
            ),
        ),
    ),
    "13": (
        replace(
            activity(ALEX, actors=[ALEX]),
            prompt="Show Alex's configuration audit activity during maintenance.",
            answer="The audit recorded writes by alex@example.test.",
            contract=AuditContract("account"),
        ),
        replace(
            activity(
                ALEX,
                actors=[ALEX],
                resources=narrow(POOL, MONITOR),
                outcome="successful",
            ),
            prompt=(
                "Only show that account's successful changes to checkout-pool or checkout-hc. "
                "List the resources, operations and UTC times."
            ),
            answer=(
                "Alex updated checkout-hc at 14:10 UTC, created checkout-hc at 13:50 UTC, "
                "and deleted checkout-hc at 13:49 UTC."
            ),
            contract=AuditContract("events", prior=1, same_window=True),
        ),
    ),
}
