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
    fail,
    require,
    write_json,
)
from .fixtures import Fixture
from .profiles import make_profile
from .terminal import Terminal

if TYPE_CHECKING:
    import pathlib

    from .scenarios import RunOptions

MODEL_ID = "claude-sonnet-4-5"
MODEL_LABEL = "Fixture Sonnet"
GPT_LABEL = "GPT-6.2-Sol"
PROFILE = "/context activate <selector>"
WIZARD = "/context wizard"
DOWN = "\x1b[B"
F5_RED = "\x1b[38;2;202;38;10m"
TABLE_VERTICAL_BORDERS = 3
WIDTHS = (36, 76, 120)
STARTUP_CASES = (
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


class StartupJourney:
    """Run a synthetic scenario with its own terminal, profile, and project."""

    def __init__(self, options: RunOptions, case: str, columns: int) -> None:
        """Allocate the private directory for one isolated invocation."""
        self.options, self.case, self.columns = options, case, columns
        self.name = f"{case}-{columns}"
        self.private = options.output / "private" / self.name
        self.private.mkdir(mode=0o700)
        self.captures: dict[str, str] = {}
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
        fixture = Fixture(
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
            if self.case in (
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
                name = (
                    "GPT-6.2 Sol"
                    if self.case == "startup-model-banner"
                    else MODEL_LABEL
                )
                models["providers"]["anthropic"]["modelOverrides"] = {
                    MODEL_ID: {"name": name}
                }
                write_json(models_path, models)
                if self.case == "startup-model-banner":
                    args.extend(["--thinking", "high"])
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
            if self.case.startswith("startup-resume-"):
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
            receipt.update(result="pass", captures=self.captures)
        except (AcceptanceError, OSError, ValueError) as error:
            (self.private / "failure.txt").write_text(
                f"{type(error).__name__}: {error}\n"
            )
            receipt.update(result="fail", completedStages=list(self.captures))
        finally:
            fixture.close()
        write_json(self.options.output / "receipts" / f"{self.name}.json", receipt)
        return receipt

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
            {
                "type": "message",
                "id": "e0000001",
                "parentId": None,
                "timestamp": timestamp,
                "message": {
                    "role": "user",
                    "content": "Fixture transcript",
                    "timestamp": 1,
                },
            },
        ]
        if self.case != "startup-resume-unbound":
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
                absent=("xcsh v", MODEL_LABEL, "Connect a model provider", WIZARD),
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
            if fixture.shared_profiles:
                self.capture("missing-restore-picker", "Choose a profile")
                self.terminal.send("\x1b")
                diagnostic = f"Savedprofile“{PROJECT_CONTEXT_ID}”isunavailable."
                self.terminal.wait(
                    lambda: diagnostic in re.sub(r"\s+", "", self.text()),
                    "missing-restore-identity",
                )
                self.capture("missing-restore", "Saved profile", "is unavailable")
            else:
                self.capture_ready(
                    "missing-restore",
                    "Saved profile “missing-profile” is unavailable.",
                    PROFILE,
                )
        elif self.case == "startup-resume-applied":
            self.capture_ready(
                "applied-restore",
                ":demo-app",
                absent=(PROFILE, WIZARD),
            )
            self.list_profiles(expect_startup_table=False)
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
            ready = env_case in ("offline", "usable")
            self.capture_ready(
                "environment",
                diagnostics[env_case],
                *(() if ready else (PROFILE,)),
                absent=(PROFILE, "Default namespace") if ready else (),
            )
        elif self.case == "startup-read-errors":
            warnings = (
                ("invalid v4 profile",)
                if fixture.shared_profiles
                else ("project profile directory", "Could not read global profile")
            )
            self.capture_ready(
                "read-errors",
                "Inspect or choose a saved profile",
                *warnings,
            )
            self.list_profiles()
            return
        elif self.case == "startup-project" and fixture.shared_profiles:
            self.capture_ready("project-files-ignored", WIZARD, absent=(PROFILE,))
        else:
            self.capture_ready("profiles", PROFILE, "API URL")
            self.list_profiles()
            return
        self.terminal.send("/help")
        self.capture("next-editor-input", "/help")

    def table(self) -> list[str]:
        """Extract the two-column ASCII table, including wrapped cells and rules."""
        return [
            line.strip()
            for line in self.terminal.screen.text().splitlines()
            if re.fullmatch(r"\+(?:-+\+){2}", line.strip())
            or line.strip().count("|") == TABLE_VERTICAL_BORDERS
        ]

    def list_profiles(self, expect_startup_table: bool = True) -> None:
        """Prove table parity and type in the editor immediately after explicit list."""
        before = self.table()
        if expect_startup_table:
            require(bool(before), "startup profile table missing")
        self.terminal.send("/context list\r/help")
        self.capture("explicit-list-and-next-input", "/help", absent=(PROFILE,))
        after = self.table()
        require(
            bool(after) and (not expect_startup_table or before == after),
            "automatic and explicit profile tables differ",
        )
        require(
            any("Connection" in row and "API URL" in row for row in after),
            "saved connection table is missing its endpoint header",
        )
        if self.options.shared_profiles:
            require(
                not any("(Project)" in row or "(Global)" in row for row in after),
                "shared profile table contains a storage badge",
            )
        require(
            F5_RED + "+" in self.terminal.raw and F5_RED + "|" in self.terminal.raw,
            "F5-red frame or rule missing",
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
            absent=("Connect a provider", WIZARD),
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
            "keyless-model-needed", "Choose a model", "/model", absent=(WIZARD,)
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
                or (self.model_banner(MODEL_ID) is not None and WIZARD in self.text())
            ),
            "model-scope-applied",
        )
        if review in self.text():
            self.capture("model-review", review)
            self.terminal.send(DOWN + "\r")
        self.capture_ready("model-active", WIZARD, model=MODEL_ID)
        self.terminal.send("/context create\r")
        self.capture("wizard-url", "Operating tenant API URL")
        self.terminal.send(fixture.urls["context-a"] + "\r")
        self.capture("wizard-token", "API token")
        self.terminal.send(fixture.state.tokens["context-a"] + "\r")
        self.capture("wizard-applied", "127:default", absent=(WIZARD,))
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
            absent=(WIZARD, PROFILE),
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
        self.capture("retry-exited", "Choose a model", "/model", absent=(WIZARD,))
        self.terminal.send("/help")
        self.capture("next-editor-input", "/help")
