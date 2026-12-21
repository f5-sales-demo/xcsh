"""Natural-language XC mutation and explicit inspection turns."""

from __future__ import annotations

import dataclasses
from typing import TYPE_CHECKING

from .conversation_cases import Exchange, Turn, api
from .xc_api_prompts import HC, bind_prompt

if TYPE_CHECKING:
    from collections.abc import Callable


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
