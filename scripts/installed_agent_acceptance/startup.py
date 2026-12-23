"""Deterministic terminal journeys for the installed startup banner."""

from __future__ import annotations

import json
import re
import shutil
import uuid
from typing import TYPE_CHECKING

from .common import (
    CONTEXT_IDS,
    PROJECT_CONTEXT_ID,
    SAVED_CONNECTION_VERSION,
    AcceptanceError,
    Json,
    fail,
    require,
    text_content,
    write_json,
)
from .fixtures import Fixture
from .profiles import make_profile, messages_in, qualify_scripted_family
from .provider import message_events
from .terminal import Terminal

if TYPE_CHECKING:
    import pathlib

    from .scenarios import RunOptions

MODEL_ID = "claude-sonnet-4-5"
MODEL_LABEL = "Fixture Sonnet"
GPT_LABEL = "GPT-6.2-Sol"
PROFILE = "Optional F5 XC setup · /context"
DOWN = "\x1b[B"
WIDTHS = (36, 76, 120)
MODEL_SETUP_CASES = ("startup-family-submit", "startup-family-focused-card")
SETUP_PROMPT = "Please give a short greeting."
SETUP_REPLY = "ENTER_SETUP_OK"
SETUP_REOPEN = "Enter to reopen setup"
STARTUP_CASES = (
    *MODEL_SETUP_CASES,
    "startup-first-run",
    "startup-login-empty",
    "startup-login-unavailable",
    "startup-model-banner",
    "startup-quiet",
    "startup-project",
    "startup-global",
    "startup-mixed",
    "startup-read-errors",
    "startup-env-url-only",
    "startup-env-token-only",
    "startup-env-invalid-url",
    "startup-env-invalid-token",
    "startup-env-rejected",
    "startup-env-offline",
    "startup-env-usable",
    "startup-resume-unbound",
    "startup-resume-missing",
    "startup-resume-applied",
)


class ModelSetupFixture(Fixture):
    """Return a single reply for an ordinary user turn."""

    def provider_response(self, body: Json) -> list[tuple[str, Json]]:
        """Reply without requesting any tools."""
        return message_events(body["model"], text=SETUP_REPLY)


class StartupJourney:
    """Run a synthetic scenario with its own terminal, profile, and project."""

    def __init__(self, options: RunOptions, case: str, columns: int) -> None:
        """Allocate the private directory for one isolated invocation."""
        self.options, self.case, self.columns = options, case, columns
        self.name = f"{case}-{columns}"
        self.private = options.output / "private" / self.name
        self.private.mkdir(mode=0o700)
        self.captures: dict[str, str] = {}
        self.observations: Json = {}
        self._terminal: Terminal | None = None

    @property
    def terminal(self) -> Terminal:
        """Return the terminal while this journey owns a running instance."""
        if self._terminal is None:
            fail("startup terminal is inactive")
        return self._terminal

    def execute(self) -> dict:
        """Return sanitized observations and preserve raw failures in the private directory."""
        env_case = self.case.removeprefix("startup-env-")
        model_setup = self.case in MODEL_SETUP_CASES
        fixture_type = ModelSetupFixture if model_setup else Fixture
        fixture = fixture_type(
            self.private,
            self.options.tls,
            "environment" if env_case != self.case else "no-context",
            shared_profiles=self.options.shared_profiles,
        )
        receipt = dict(
            self.options.fingerprint, scenario=self.case, columns=self.columns
        )
        try:
            profile, cwd, env, args = make_profile(
                self.private,
                fixture,
                self.options.executable,
                "deterministic",
                self.options.tls,
                None,
            )
            env["COLORTERM"] = "truecolor"
            contexts = profile / "xdg-config/xcsh/contexts"
            local = cwd / ".xcsh/contexts"
            self.configure_provider(profile, fixture, env, args)
            project_cases = (
                ("startup-project", "startup-mixed")
                if fixture.shared_profiles
                else ("startup-project", "startup-mixed", "startup-read-errors")
            )
            if self.case in project_cases:
                local.mkdir(parents=True)
                local_profile = json.loads(
                    (contexts / (CONTEXT_IDS["context-a"] + ".json")).read_text()
                )
                local_profile["id"] = PROJECT_CONTEXT_ID
                write_json(local / (PROJECT_CONTEXT_ID + ".json"), local_profile)
            if self.case == "startup-project":
                shutil.rmtree(contexts)
            if self.case == "startup-read-errors":
                if not fixture.shared_profiles:
                    shutil.rmtree(local)
                    local.write_text("not a profile directory")
                (contexts / "7cf1e44e-cc5c-4ff2-8bc0-81a0c0659173.json").write_text(
                    "invalid JSON"
                )
            self.set_environment_case(env, fixture, env_case)
            if self.case == "startup-quiet":
                args.append("--quiet-startup")
            if (
                self.case.startswith("startup-resume-")
                or self.case == "startup-family-focused-card"
            ):
                target = self.seed_session(profile, cwd, fixture, local)
                if self.case != "startup-resume-unbound":
                    args.extend(["--session", str(target)])
            self._terminal = Terminal(
                args, env, cwd, self.private, columns=self.columns, rows=54
            )
            try:
                self.exercise(fixture, profile, env_case, (args, env, cwd))
            finally:
                if self._terminal is not None:
                    self._terminal.close()
                    self._terminal = None
            captured = "\n".join(self.captures.values())
            require(
                not any(token in captured for token in fixture.state.tokens.values()),
                "credential appeared in a startup frame",
            )
            receipt.update(result="pass", captures=self.captures, **self.observations)
        except (AcceptanceError, OSError, ValueError) as error:
            (self.private / "failure.txt").write_text(
                f"{type(error).__name__}: {error}\n"
            )
            receipt.update(
                result="fail", completedStages=list(self.captures), **self.observations
            )
        finally:
            fixture.close()
        write_json(self.options.output / "receipts" / f"{self.name}.json", receipt)
        return receipt

    def configure_provider(
        self,
        profile: pathlib.Path,
        fixture: Fixture,
        env: dict[str, str],
        args: list[str],
    ) -> None:
        """Select a synthetic provider profile for the startup case."""
        contexts = profile / "xdg-config/xcsh/contexts"
        if self.case in MODEL_SETUP_CASES:
            env.pop("ANTHROPIC_API_KEY")
            del args[-4:]
            qualify_scripted_family(profile, fixture, select_family=True)
        elif self.case in (
            "startup-first-run",
            "startup-quiet",
        ) or self.case.startswith("startup-login-"):
            shutil.rmtree(contexts)
            env.pop("ANTHROPIC_API_KEY")
            (profile / "config/agent/models.yml").unlink()
            del args[-4:]
        else:
            models_path = profile / "config/agent/models.yml"
            models = json.loads(models_path.read_text())
            name = "GPT-6.2 Sol" if self.case == "startup-model-banner" else MODEL_LABEL
            models["providers"]["anthropic"]["modelOverrides"] = {
                MODEL_ID: {"name": name}
            }
            write_json(models_path, models)
            if self.case == "startup-model-banner":
                args.extend(["--thinking", "high"])

    @staticmethod
    def set_environment_case(
        env: dict[str, str], fixture: Fixture, env_case: str
    ) -> None:
        """Adjust only the environment fixture fields relevant to the case."""
        if env_case == "url-only":
            env.pop("XCSH_API_TOKEN")
        elif env_case == "token-only":
            env.pop("XCSH_API_URL")
        elif env_case == "invalid-url":
            env["XCSH_API_URL"] = "invalid-synthetic-url"
        elif env_case == "invalid-token":
            env["XCSH_API_TOKEN"] = fixture.state.tokens["environment"] + " invalid"
        elif env_case in ("rejected", "offline"):
            fixture.state.auth_status = 401 if env_case == "rejected" else 503

    def seed_session(
        self,
        profile: pathlib.Path,
        cwd: pathlib.Path,
        fixture: Fixture,
        local: pathlib.Path,
    ) -> pathlib.Path:
        """Create a previous conversation using the public saved session format."""
        timestamp = "2026-01-02T03:04:05.000Z"
        session_id = str(uuid.uuid4())
        target = profile / "sessions" / f"2026-01-02T03-04-05-000Z_{session_id}.jsonl"
        entries = [
            {
                "type": "session",
                "version": 3,
                "id": session_id,
                "timestamp": timestamp,
                "cwd": str(cwd),
                "title": "Fixture conversation",
                "titleSource": "user",
            },
        ]
        if self.case == "startup-family-focused-card":
            messages = self.tool_card_messages()
        else:
            messages = [
                {"role": "user", "content": "Fixture transcript", "timestamp": 1}
            ]
        for index, message in enumerate(messages, start=1):
            entries.append(
                {
                    "type": "message",
                    "id": f"e{index:07d}",
                    "parentId": f"e{index - 1:07d}" if index > 1 else None,
                    "timestamp": timestamp,
                    "message": message,
                }
            )
        if self.case in ("startup-resume-applied", "startup-resume-missing"):
            applied = self.case == "startup-resume-applied"
            if applied and not fixture.shared_profiles:
                local.mkdir(parents=True)
                write_json(
                    local / (PROJECT_CONTEXT_ID + ".json"),
                    {"id": PROJECT_CONTEXT_ID, "profileId": CONTEXT_IDS["context-a"]},
                )
            if fixture.shared_profiles:
                profile_id = CONTEXT_IDS["context-a"] if applied else PROJECT_CONTEXT_ID
                target_fields = {"contextName": profile_id}
            else:
                profile_id = CONTEXT_IDS["context-a"]
                target_fields = {
                    "contextName": PROJECT_CONTEXT_ID if applied else "missing-profile",
                    "source": "local" if applied else "global",
                }
            entries.append(
                {
                    "type": "context_change",
                    "id": "e0000002",
                    "parentId": "e0000001",
                    "timestamp": timestamp,
                    **target_fields,
                    "tenant": "127",
                    "origin": fixture.urls["context-a"],
                    "namespace": "demo-app",
                    **(
                        {
                            "contextBinding": {
                                "projectRoot": str(cwd.resolve()),
                                "profileId": profile_id,
                                "origin": fixture.urls["context-a"],
                                "tenant": {"kind": "operating"},
                            }
                        }
                        if applied or fixture.shared_profiles
                        else {}
                    ),
                }
            )
        target.write_text("".join(json.dumps(entry) + "\n" for entry in entries))
        return target

    @staticmethod
    def tool_card_messages() -> list[Json]:
        """Seed a real transcript tool card without adding a user turn or request."""
        return [
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "id": "call_fixture_card",
                        "name": "bash",
                        "arguments": {"command": "printf fixture"},
                    },
                ],
                "api": "anthropic-messages",
                "provider": "anthropic",
                "model": "claude-sonnet-5-5",
                "usage": {
                    "input": 0,
                    "output": 0,
                    "cacheRead": 0,
                    "cacheWrite": 0,
                    "totalTokens": 0,
                    "cost": {
                        "input": 0,
                        "output": 0,
                        "cacheRead": 0,
                        "cacheWrite": 0,
                        "total": 0,
                    },
                },
                "stopReason": "toolUse",
                "timestamp": 1,
            },
            {
                "role": "toolResult",
                "toolCallId": "call_fixture_card",
                "toolName": "bash",
                "content": [
                    {
                        "type": "text",
                        "text": "\n".join(f"{i:04d}" for i in range(1, 13)),
                    }
                ],
                "isError": False,
                "timestamp": 2,
            },
        ]

    def text(self) -> str:
        """Match text across terminal line wraps."""
        return " ".join(self.terminal.screen.text().split())

    def capture(self, label: str, *required: str, absent: tuple[str, ...] = ()) -> None:
        """Retain a viewport only after checking its expected state."""
        self.terminal.wait(lambda: all(part in self.text() for part in required), label)
        self.terminal.settle(0.15)
        view = self.terminal.screen.text()
        require(
            not any(part in self.text() for part in absent),
            f"unexpected content at {label}",
        )
        self.terminal.capture(label)
        self.captures[label] = re.sub(
            r"/[^\s|]*startup-[a-z0-9-]+-\d+/profile", "<fixture>", view
        ).strip("\n")

    def model_banner(self, label: str) -> list[str] | None:
        """Read the startup region from the model label under the logo to the editor."""
        lines = self.terminal.screen.text().splitlines()
        editor = max(
            (i for i, line in enumerate(lines) if re.match(r"^\+-(?: +\d+%|<)", line)),
            default=0,
        )
        for i in range(1, editor):
            if (
                lines[i].strip() == label
                and re.fullmatch(r"\+-+\+", lines[i - 1])
                and any("xcsh v" in line for line in lines[:i])
            ):
                return [line.strip() for line in lines[i:editor]]
        return None

    def capture_ready(
        self,
        label: str,
        *required: str,
        model: str = f"{MODEL_LABEL} high",
        absent: tuple[str, ...] = (),
    ) -> None:
        """Capture a ready editor only after seeing the compact model banner."""
        self.terminal.wait(
            lambda: self.model_banner(model) is not None, label + "-banner"
        )
        self.capture(label, *required)
        banner = self.model_banner(model)
        if banner is None:
            fail(f"model banner disappeared at {label}")
        region = " ".join(" ".join(banner).split())
        require(
            "/model" not in banner
            and "Change model" not in banner
            and not any(line.startswith("Active model ·") for line in banner)
            and not any(part in region for part in absent),
            f"unexpected model or XC hint at {label}",
        )

    def exercise(
        self,
        fixture: Fixture,
        profile: pathlib.Path,
        env_case: str,
        launch: tuple[list[str], dict[str, str], pathlib.Path],
    ) -> None:
        """Drive the command or journey relevant to this starting condition."""
        self.terminal.wait(lambda: "\x1b[?2004h" in self.terminal.raw, "input-handler")
        if self.case in MODEL_SETUP_CASES:
            self.model_setup(fixture, profile)
            return
        if self.case == "startup-first-run":
            self.first_run(fixture, profile, launch)
            return
        if self.case.startswith("startup-login-"):
            self.login_recovery(fixture)
            return
        if self.case == "startup-quiet":
            self.terminal.send("editor-ready")
            self.capture(
                "quiet-editor",
                "editor-ready",
                absent=("xcsh v", MODEL_LABEL, "Connect a model provider", PROFILE),
            )
            return
        if self.case == "startup-model-banner":
            self.capture_ready("high", PROFILE, model=GPT_LABEL + " high")
            self.terminal.send("! printf '%04d\\n' {1..80}\r")
            self.capture("collapsed-transcript", "more lines")
            self.terminal.send("\x0f")
            self.capture("scrolled-transcript", "0080", absent=("xcsh v", GPT_LABEL))
        elif self.case == "startup-resume-unbound":
            self.capture_ready("before-resume", PROFILE)
            self.terminal.send("/resume\r")
            self.capture(
                "resume-picker", "Resume a previous session", "Fixture conversa"
            )
            self.terminal.send("\r")
            self.capture("resume-review", "Review session resume")
            self.terminal.send(DOWN + "\r")
            self.capture_ready("resumed-unbound", "Fixture transcript", PROFILE)
        elif self.case == "startup-resume-missing":
            name = PROJECT_CONTEXT_ID if fixture.shared_profiles else "missing-profile"
            diagnostic = f"Savedprofile“{name}”isunavailable."
            self.terminal.wait(
                lambda: diagnostic in re.sub(r"\s+", "", self.text()),
                "missing-restore-identity",
            )
            self.capture_ready(
                "missing-restore",
                "Saved profile",
                "is unavailable.",
                "Choose another profile.",
                PROFILE,
            )
            require(
                "Choose a profile" not in self.text(), "restore interrupted the editor"
            )
        elif self.case == "startup-resume-applied":
            self.capture_ready(
                "applied-restore",
                ":demo-app",
                absent=(PROFILE,),
            )
            self.list_profiles(fixture)
            return
        elif env_case != self.case:
            diagnostics = {
                "url-only": "Set XCSH_API_TOKEN",
                "token-only": "Set XCSH_API_URL",
                "invalid-url": "Set XCSH_API_URL to a valid tenant API URL.",
                "invalid-token": "Set XCSH_API_TOKEN to a valid API token.",
                "rejected": "The tenant rejected XCSH_API_TOKEN.",
                "offline": "XC offline",
                "usable": "example-env",
            }
            self.capture_ready("environment", diagnostics[env_case], PROFILE)
        elif self.case == "startup-project" and fixture.shared_profiles:
            self.capture_ready("project-files-ignored", PROFILE, absent=("API URL",))
        else:
            self.capture_ready(
                "profiles",
                PROFILE,
                absent=("API URL", "/context activate <selector>", "Saved profiles"),
            )
            self.list_profiles(fixture)
            return
        self.terminal.send("/help")
        self.capture("next-editor-input", "/help")

    def model_setup(self, fixture: Fixture, profile: pathlib.Path) -> None:
        """Verify one fresh Enter and count loopback requests and persisted user turns."""
        self.capture("model-picker", "Model families", "Anthropic", "OpenAI")
        self.terminal.send("\x1b")
        self.capture("setup-cancelled", SETUP_REOPEN)
        self.terminal.send("blocked-typing")
        self.terminal.send("\x1b[200~blocked-paste\x1b[201~")
        self.capture(
            "locked-composer", SETUP_REOPEN, absent=("blocked-typing", "blocked-paste")
        )
        self.terminal.send("\r")
        self.capture("setup-reopened", "Model families")
        self.verify_model_turns(fixture, profile, "beforeSelection", 0)

        self.terminal.send("anthropic")
        self.capture(
            "selected-family", "Search families: anthropic", "claude-sonnet-5-5"
        )
        self.terminal.send("\r")
        self.capture(
            "family-applied", "Model family saved.", absent=("Model families",)
        )
        if self.case == "startup-family-focused-card":
            self.capture("collapsed-card", "Show details")
            self.terminal.send("\x1bOS")
            self.terminal.send("\r")
            self.capture("empty-enter-expanded-card", "Hide details", "0012")
            self.terminal.send("\r")
            self.capture("focused-collapsed-card", "Show details")

        self.terminal.send(SETUP_PROMPT)
        self.capture("draft-ready", SETUP_PROMPT)
        self.verify_model_turns(fixture, profile, "beforeSubmit", 0)
        self.terminal.send("\r")
        self.capture("reply", SETUP_REPLY)
        self.terminal.wait(
            lambda: any(
                message["role"] == "assistant" and SETUP_REPLY in text_content(message)
                for message in messages_in(profile)
            ),
            "persisted-reply",
        )
        self.verify_model_turns(fixture, profile, "afterSubmit", 1)

    def verify_model_turns(
        self, fixture: Fixture, profile: pathlib.Path, stage: str, expected: int
    ) -> None:
        """Record the independent server and journal counts for a checkpoint."""
        users = [
            text_content(message)
            for message in messages_in(profile)
            if message["role"] == "user"
        ]
        requests = list(fixture.events.provider)
        self.observations[stage] = {"requests": len(requests), "userTurns": len(users)}
        require(users == [SETUP_PROMPT] * expected, f"unexpected user turns at {stage}")
        require(len(requests) == expected, f"unexpected provider requests at {stage}")
        if expected:
            require(
                any(
                    message["role"] == "user" and SETUP_PROMPT in text_content(message)
                    for message in requests[0]["messages"]
                ),
                "model request did not carry the submitted prompt",
            )

    def list_profiles(self, fixture: Fixture) -> None:
        """Read profile summaries and type in the editor after the explicit list."""
        self.terminal.send("/context list\r/help")
        warnings = (
            (
                ("invalid v4 profile",)
                if fixture.shared_profiles
                else ("project profile directory", "Could not read global profile")
            )
            if self.case == "startup-read-errors"
            else ()
        )
        self.capture(
            "explicit-list-and-next-input",
            "Saved profiles",
            "/help",
            *warnings,
            absent=("API URL", *fixture.urls.values()),
        )

    def first_run(
        self,
        fixture: Fixture,
        profile: pathlib.Path,
        launch: tuple[list[str], dict[str, str], pathlib.Path],
    ) -> None:
        """Connect a keyless fixture provider, save a model, and apply a wizard profile."""
        self.capture(
            "connect",
            "Connect a model provider",
            "/login",
            absent=("Connect a provider", PROFILE),
        )
        self.terminal.send("/login\r")
        self.capture("login-picker", "Connect a provider")
        self.terminal.send("\x1b")
        self.capture("login-cancelled", "Connect a model provider", "/login")
        self.vllm_review(fixture)
        self.terminal.send(DOWN + "\r")
        self.capture("connected", "Provider connected", "Browse models")
        self.terminal.send("\r")
        self.capture("model-picker", "claude-sonnet-4-5")
        self.terminal.send("\x1b")
        self.capture("model-picker-cancelled", "Provider connected", "Browse models")
        self.terminal.send("\x1b")
        self.capture(
            "keyless-model-needed", "Choose a model", "/model", absent=(PROFILE,)
        )
        self.terminal.send("/model\r")
        self.capture("model-picker-reopened", "claude-sonnet-4-5")
        self.terminal.send("\r")
        self.capture("model-reasoning", "Reasoning")
        self.terminal.send("\r")
        self.capture("model-scope", "Save as default")
        self.terminal.send(DOWN + "\r")
        review = "Review model selection"
        self.terminal.wait(
            lambda: (
                review in self.text()
                or (self.model_banner(MODEL_ID) is not None and PROFILE in self.text())
            ),
            "model-scope-applied",
        )
        if review in self.text():
            self.capture("model-review", review)
            self.terminal.send(DOWN + "\r")
        self.capture_ready("model-active", PROFILE, model=MODEL_ID)
        self.terminal.send("/context create\r")
        self.capture("wizard-url", "Operating tenant API URL")
        self.terminal.send(fixture.urls["context-a"] + "\r")
        self.capture("wizard-token", "API token")
        self.terminal.send(fixture.state.tokens["context-a"] + "\r")
        self.capture("wizard-applied", "127:default", absent=(PROFILE,))
        connections = [
            json.loads(file.read_text())
            for file in (profile / "xdg-config/xcsh/contexts").glob("*.json")
        ]
        require(
            len(connections) == 1
            and connections[0].get("version") == SAVED_CONNECTION_VERSION
            and connections[0].get("kind") == "connection"
            and connections[0].get("apiUrl") == fixture.urls["context-a"]
            and "defaultNamespace" not in connections[0],
            "wizard did not persist the v4 connection",
        )
        self.terminal.send("/help")
        self.capture("next-editor-input", "/help")
        args, env, cwd = launch
        self.terminal.close()
        self._terminal = None
        restart = self.private / "restart"
        restart.mkdir()
        self._terminal = Terminal(
            args, env, cwd, restart, columns=self.columns, rows=54
        )
        self.capture_ready(
            "restart",
            "127:default",
            model=MODEL_ID,
            absent=(PROFILE,),
        )

    def vllm_review(self, fixture: Fixture) -> None:
        """Reach the saved connection review through the explicit login command."""
        self.terminal.send("/login vllm\r")
        self.capture("endpoint", "vLLM Base URL")
        self.terminal.send(fixture.provider_url + "\r")
        self.capture("credential", "Optional vLLM API key")
        self.terminal.send("\r")
        self.capture("connection-review", "Review vLLM connection")

    def login_recovery(self, fixture: Fixture) -> None:
        """Retry broken post-commit discovery without entering credentials again."""
        self.capture("before-login", "Connect a model provider", "/login")
        self.vllm_review(fixture)
        if self.case == "startup-login-empty":
            fixture.state.model_ids = []
        else:
            fixture.state.model_status = 503
        self.terminal.send(DOWN + "\r")
        self.capture(
            "connection-saved",
            "Connection saved",
            "Retry connection",
            absent=("Browse models",),
        )
        fixture.state.model_status = 200
        fixture.state.model_ids = ["claude-sonnet-4-5"]
        self.terminal.send("\r")
        self.capture("retry-connected", "Provider connected", "Browse models")
        self.terminal.send("\x1b")
        self.capture("retry-exited", "Choose a model", "/model", absent=(PROFILE,))
        self.terminal.send("/help")
        self.capture("next-editor-input", "/help")
