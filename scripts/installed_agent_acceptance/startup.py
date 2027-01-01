"""Deterministic terminal journeys for the installed startup banner."""

from __future__ import annotations

import json
import re
import shutil
import uuid
from http import HTTPStatus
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
from .profiles import (
    make_profile,
    messages_in,
    profile_directory,
    qualify_scripted_family,
)
from .provider import message_events
from .terminal import EDITOR_BORDER, Terminal, TerminalWaitError

if TYPE_CHECKING:
    import pathlib

    from .scenarios import RunOptions

MODEL_LABEL = "Anthropic · LiteLLM"
PROFILE = "Optional F5 XC setup · /login"
DOWN = "\x1b[B"
WIDTHS = (36, 76, 120)
MODEL_SETUP_CASES = ("startup-family-submit", "startup-family-focused-card")
PROVIDER_RECOVERY_CASES = ("startup-provider-empty", "startup-provider-unavailable")
SETUP_PROMPT = "Please give a short greeting."
SETUP_REPLY = "ENTER_SETUP_OK"
IDLE_SETUP_HINT = "Enter to reopen setup"
STARTUP_CASES = (
    *MODEL_SETUP_CASES,
    "startup-first-run",
    *PROVIDER_RECOVERY_CASES,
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
        self.catalog_model_ids: list[str] = []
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
                scripted_family=True,
            )
            env["COLORTERM"] = "truecolor"
            contexts = profile_directory(
                profile, shared_profiles=fixture.shared_profiles
            )
            local = cwd / ".xcsh/contexts"
            first_run_config = self.configure_provider(profile, fixture)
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
                self.exercise(
                    fixture, profile, env_case, (args, env, cwd), first_run_config
                )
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
            if isinstance(error, TerminalWaitError):
                receipt["diagnostic"] = error.diagnostic()
        finally:
            fixture.close()
        write_json(self.options.output / "receipts" / f"{self.name}.json", receipt)
        return receipt

    def configure_provider(
        self,
        profile: pathlib.Path,
        fixture: Fixture,
    ) -> Json | None:
        """Select a synthetic provider profile for the startup case."""
        contexts = profile_directory(profile, shared_profiles=fixture.shared_profiles)
        if self.case in (*MODEL_SETUP_CASES, *PROVIDER_RECOVERY_CASES):
            qualify_scripted_family(profile, fixture, select_family=True)
        if self.case in PROVIDER_RECOVERY_CASES:
            self.catalog_model_ids = fixture.state.model_ids
            if self.case == "startup-provider-empty":
                fixture.state.model_ids = []
            else:
                fixture.state.model_status = HTTPStatus.SERVICE_UNAVAILABLE
        if self.case in ("startup-first-run", "startup-quiet"):
            shutil.rmtree(contexts)
            (profile / "config/agent/models.yml").unlink()
            config_path = profile / "config/agent/config.yml"
            config = json.loads(config_path.read_text())
            config.pop("routing", None)
            config.pop("modelProviderAllowlist", None)
            write_json(config_path, config)
            if self.case == "startup-first-run":
                return config
        return None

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
                    "type": "login_change",
                    "id": "e0000002",
                    "parentId": "e0000001",
                    "timestamp": timestamp,
                    **target_fields,
                    "tenant": "example-corp",
                    "origin": fixture.urls["context-a"],
                    "namespace": "demo-app",
                    **(
                        {
                            "loginBinding": {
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

    def capture(
        self,
        label: str,
        *required: str,
        absent: tuple[str, ...] = (),
        startup: bool = False,
    ) -> None:
        """Retain a viewport only after checking its expected state."""
        wait = self.terminal.wait_for_startup if startup else self.terminal.wait
        wait(lambda: all(part in self.text() for part in required), label)
        self.record_capture(label, absent)

    def record_capture(self, label: str, absent: tuple[str, ...] = ()) -> None:
        """Record the matched viewport after checking forbidden content."""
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

    def capture_setup_dismissed(
        self, label: str, picker_label: str, *, absent: tuple[str, ...] = ()
    ) -> None:
        """Wait for the composer after the named model picker closes."""
        self.terminal.wait(
            lambda: self.terminal.has_editor() and picker_label not in self.text(),
            label,
        )
        self.record_capture(label, (picker_label, IDLE_SETUP_HINT, *absent))

    def model_banner(self) -> list[str] | None:
        """Read the startup region from the model label under the logo to the editor."""
        lines = self.terminal.screen.text().splitlines()
        editor = max(
            (i for i, line in enumerate(lines) if EDITOR_BORDER.match(line)),
            default=0,
        )
        for i in range(1, editor):
            if (
                lines[i].strip() == MODEL_LABEL
                and re.fullmatch(r"\+-+\+", lines[i - 1])
                and any("xcsh v" in line for line in lines[:i])
            ):
                return [line.strip() for line in lines[i:editor]]
        return None

    def capture_ready(
        self,
        label: str,
        *required: str,
        absent: tuple[str, ...] = (),
        startup: bool = False,
        identity: str = "",
    ) -> None:
        """Capture a ready editor only after seeing the compact model banner."""
        if startup:

            def expected_screen() -> bool:
                text = self.text()
                return (
                    self.model_banner() is not None
                    and all(part in text for part in required)
                    and (not identity or identity in re.sub(r"\s+", "", text))
                )

            self.terminal.wait_for_startup(expected_screen, label)
            self.record_capture(label)
        else:
            self.terminal.wait(
                lambda: self.model_banner() is not None, label + "-banner"
            )
            self.capture(label, *required)
        banner = self.model_banner()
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
        first_run_config: Json | None,
    ) -> None:
        """Drive the command or journey relevant to this starting condition."""
        if self.case in MODEL_SETUP_CASES:
            self.model_setup(fixture, profile)
            return
        if self.case == "startup-first-run":
            if first_run_config is None:
                fail("missing first-run fixture configuration")
            self.first_run(fixture, profile, launch, first_run_config)
            return
        if self.case in PROVIDER_RECOVERY_CASES:
            self.provider_recovery(fixture)
            return
        if self.case == "startup-quiet":
            self.capture("quiet-picker", "Add Model Provider", startup=True)
            self.terminal.send("\x1b")
            self.terminal.wait(
                lambda: (
                    self.terminal.has_editor()
                    and "Add Model Provider" not in self.text()
                ),
                "quiet-picker-dismissed",
            )
            self.terminal.send("/help")
            self.capture(
                "quiet-editor",
                "/help",
                absent=("xcsh v", MODEL_LABEL, "Connect a model provider", PROFILE),
            )
            return
        if self.case == "startup-model-banner":
            self.capture_ready("family", PROFILE, startup=True)
            self.terminal.send("! printf '%04d\\n' {1..80}\r")
            self.capture("collapsed-transcript", "more lines")
            self.terminal.send("\x0f")
            self.capture("scrolled-transcript", "0080", absent=("xcsh v", MODEL_LABEL))
        elif self.case == "startup-resume-unbound":
            self.capture_ready("before-resume", PROFILE, startup=True)
            self.terminal.send("/resume\r")
            self.capture(
                "resume-picker", "Resume a previous session", "Fixture conversa"
            )
            self.terminal.send("Fixture")
            self.capture(
                "resume-target", "Search: Fixture", "Fixture conversa", "1 / 1"
            )
            self.terminal.send("\r")
            self.terminal.wait(
                lambda: (
                    self.terminal.has_editor() and "Fixture transcript" in self.text()
                ),
                "resumed-unbound",
            )
            self.record_capture("resumed-unbound")
            require(
                not self.terminal.has_context_indicator(),
                "resuming the unbound session selected a context",
            )
        elif self.case == "startup-resume-missing":
            name = PROJECT_CONTEXT_ID if fixture.shared_profiles else "missing-profile"
            self.capture_ready(
                "missing-restore",
                "Saved profile",
                "is unavailable.",
                "Choose another profile.",
                PROFILE,
                startup=True,
                identity=f"Savedprofile“{name}”isunavailable.",
            )
            require(
                "Choose a profile" not in self.text(), "restore interrupted the editor"
            )
        elif self.case == "startup-resume-applied":
            self.capture_ready(
                "applied-restore",
                ":demo-app",
                absent=(PROFILE,),
                startup=True,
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
            self.capture_ready(
                "environment", diagnostics[env_case], PROFILE, startup=True
            )
        elif self.case == "startup-project" and fixture.shared_profiles:
            self.capture_ready(
                "project-files-ignored", PROFILE, absent=("API URL",), startup=True
            )
        else:
            self.capture_ready(
                "profiles",
                PROFILE,
                absent=("API URL", "/login activate <selector>", "Saved profiles"),
                startup=True,
            )
            self.list_profiles(fixture)
            return
        self.terminal.send("/help")
        self.capture("next-editor-input", "/help")

    def model_setup(self, fixture: Fixture, profile: pathlib.Path) -> None:
        """Verify one fresh Enter and count loopback requests and persisted user turns."""
        self.capture("model-picker", "Model providers", "LiteLLM", startup=True)
        self.terminal.send("\x1b")
        self.capture_setup_dismissed("setup-cancelled", "Model providers")
        self.terminal.send("blocked-typing")
        self.terminal.send("\x1b[200~blocked-paste\x1b[201~")
        self.capture_setup_dismissed(
            "locked-composer",
            "Model providers",
            absent=("blocked-typing", "blocked-paste"),
        )
        self.terminal.send("\r")
        self.capture("setup-reopened", "Model providers")
        self.terminal.send("\r")
        self.capture("family-choice", "Model families", "Anthropic", "OpenAI")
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
        self.terminal.send("/login list\r/help")
        warnings = (
            (
                ("invalid login profile",)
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
        config: Json,
    ) -> None:
        """Open setup from an empty profile, then configure a saved provider and tenant."""
        self.capture(
            "connect",
            "Add Model Provider",
            "Claude Pro",
            absent=(PROFILE,),
            startup=True,
        )
        self.terminal.send("\x1b")
        self.capture_setup_dismissed("setup-cancelled", "Add Model Provider")
        self.terminal.send("/model\r")
        self.capture("model-actions", "Model providers", "Apply model family")
        self.terminal.send(DOWN + "\r")
        self.capture("setup-reopened", "Add Model Provider")

        args, env, cwd = launch
        self.terminal.close()
        self._terminal = None
        qualify_scripted_family(profile, fixture, select_family=True, config=config)
        connected = self.private / "connected"
        connected.mkdir()
        self._terminal = Terminal(
            args,
            env,
            cwd,
            connected,
            columns=self.columns,
            rows=54,
            launch_phase="connected-relaunch",
        )
        self.capture("connected", "Model providers", "LiteLLM", startup=True)
        self.terminal.send("\r")
        self.capture("family-choice", "Model families", "Anthropic", "OpenAI")
        self.terminal.send("anthropic")
        self.capture("family-focused", "Search families: anthropic", "select family")
        self.terminal.send("\r")
        self.capture("family-saved", "Model family saved.", absent=("Model families",))
        self.capture_ready("model-active", PROFILE)
        self.terminal.send("/login create\r")
        self.capture("wizard-url", "Operating tenant API URL")
        self.terminal.send(fixture.urls["context-a"] + "\r")
        self.capture("wizard-token", "API token")
        self.terminal.send(fixture.state.tokens["context-a"] + "\r")
        self.capture("wizard-applied", "127:default", absent=(PROFILE,))
        connections = [
            json.loads(file.read_text())
            for file in (profile / "xdg-config/xcsh/login-profiles").glob("*.json")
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
            args,
            env,
            cwd,
            restart,
            columns=self.columns,
            rows=54,
            launch_phase="saved-profile-relaunch",
        )
        self.capture_ready(
            "restart",
            "127:default",
            absent=(PROFILE,),
            startup=True,
        )

    def provider_recovery(self, fixture: Fixture) -> None:
        """Refresh an empty or unreachable LiteLLM catalog from the family review."""
        self.capture("configured", "Model providers", "LiteLLM", startup=True)
        self.terminal.send("\r")
        self.capture("family-choice", "Model families")
        self.terminal.send("anthropic")
        empty = self.case == "startup-provider-empty"
        self.capture(
            "catalog-unavailable",
            "Search families: anthropic",
            "No approved route" if empty else "Refresh catalog",
            "Enter: refresh catalog",
            absent=("claude-sonnet-5-5",),
        )
        failure_status = HTTPStatus.OK if empty else HTTPStatus.SERVICE_UNAVAILABLE
        require(
            any(
                event["status"] == failure_status and event["modelCount"] == 0
                for event in fixture.events.catalog
            ),
            "did not observe the requested catalog failure",
        )
        before = len(fixture.events.catalog)
        fixture.state.model_status = HTTPStatus.OK
        fixture.state.model_ids = self.catalog_model_ids
        self.terminal.send("\r")
        self.capture("catalog-refreshed", "claude-sonnet-5-5", "select family")
        require(
            any(
                event["status"] == HTTPStatus.OK
                and event["modelCount"] == len(self.catalog_model_ids)
                for event in fixture.events.catalog[before:]
            ),
            "catalog recovery did not request fresh assignments",
        )
        self.observations["catalogRequests"] = len(fixture.events.catalog) - before
        self.terminal.send("\r")
        self.capture(
            "returned-to-composer", "Model family saved.", absent=("Model families",)
        )
        self.terminal.send(SETUP_PROMPT)
        self.capture("draft-ready", SETUP_PROMPT)
