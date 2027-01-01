"""Installed executable acceptance: profiles."""

from __future__ import annotations

import hashlib
import json
import os
import time
import uuid
from http import HTTPStatus
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from .common import (
    API_PATH,
    CONTEXT_A,
    CONTEXT_IDS,
    CONTEXT_REQUIRED,
    PROJECT_CONTEXT_ID,
    SAVED_CONNECTION_VERSION,
    WORKSPACE_SCENARIOS,
    Json,
    fail,
    write_json,
)

if TYPE_CHECKING:
    import pathlib

    from .fixtures import Fixture
    from .terminal import Terminal


def session_files(profile: pathlib.Path) -> list[pathlib.Path]:
    """Find the fixture's general session and its tenant workspace journals."""
    return sorted(
        [
            *(profile / "sessions").glob("**/*.jsonl"),
            *(profile / "config/agent/sessions/.tenant-workspaces").glob(
                "**/sessions/*.jsonl"
            ),
        ],
        key=lambda file: file.name,
    )


def messages_in(profile: pathlib.Path) -> list[Json]:
    """Read complete persisted messages while a session writer may still be active."""
    return [
        entry["message"]
        for entry in persisted_entries(profile)
        if entry.get("type") == "message"
    ]


def persisted_entries(profile: pathlib.Path) -> list[Json]:
    """Read complete journal records while a session writer may still be active."""
    return [
        json.loads(line)
        for file in session_files(profile)
        for line in file.read_bytes().splitlines(keepends=True)
        if line.endswith(b"\n")
    ]


def observe_profile(
    profile: pathlib.Path,
    contexts: pathlib.Path,
    pointer: pathlib.Path,
    saved: dict[str, bytes],
    expected_pointer: bytes | None,
    fixture: Fixture,
) -> Json:
    """Recheck saved bytes, transcript completeness and the recorded fallback sentinel."""
    files = session_files(profile)
    complete = bool(files) and all(file.read_bytes().endswith(b"\n") for file in files)
    thoughts = [
        entry.get("thinkingLevel")
        for entry in persisted_entries(profile)
        if entry.get("type") == "thinking_level_change"
    ]
    actual = {p.name: p.read_bytes() for p in contexts.glob("*.json")}
    return {
        "savedProfilesUnchanged": actual == saved,
        "startupPointerUnchanged": (pointer.read_bytes() if pointer.exists() else None)
        == expected_pointer,
        "externalRgExecutions": len(
            (profile / "external-rg.log").read_text().splitlines()
        )
        if (profile / "external-rg.log").exists()
        else 0,
        "evidenceComplete": complete,
        "inheritedFallbackUnused": not any(
            r.get("endpoint") == "inherited" for r in fixture.events.requests
        ),
        "thinkingLevel": thoughts[-1] if thoughts else None,
    }


def bang_command(terminal: Terminal, command: str, expected_output: str) -> None:
    """Observe non-echoed output now and retain obligations for lazy session persistence."""
    terminal.send("! " + command + "\r")
    terminal.wait(lambda: expected_output in terminal.screen.text(), "bang-output")
    terminal.settle()
    terminal.capture("bang-command")
    terminal.bang_obligations.append((command, expected_output))


def has_saved_context(scenario: str) -> bool:
    """Return whether this case starts with a saved connection."""
    return scenario != "no-context" and not scenario.startswith("environment")


def uses_project_link(scenario: str, shared_profiles: bool) -> bool:
    """The legacy project link starts a general session with a saved connection."""
    return (
        not shared_profiles and has_saved_context(scenario) and scenario != "explicit"
    )


def profile_directory(profile: pathlib.Path, *, shared_profiles: bool) -> pathlib.Path:
    """Select the profile layout for the executable used by the fixture."""
    directory = "login-profiles" if shared_profiles else "contexts"
    return profile / "xdg-config" / "xcsh" / directory


def startup_pointer(contexts: pathlib.Path, shared_profiles: bool) -> pathlib.Path:
    """Locate the saved selector for the installed executable's profile layout."""
    return contexts.parent / (
        "default-login-profile.json" if shared_profiles else "active_context"
    )


def remember_context(agent: pathlib.Path, cwd: pathlib.Path, origin: str) -> None:
    """Seed the shared profile recalled by interactive startup."""
    project_id = hashlib.sha256(str(cwd.resolve()).encode()).hexdigest()
    recent = agent / "sessions/.tenant-workspaces"
    recent.mkdir(parents=True, mode=0o700)
    write_json(
        recent / f"login-project-{project_id}.json",
        [
            {
                "target": {"name": CONTEXT_IDS["context-a"]},
                "origin": origin,
                "scope": {"kind": "operating"},
            }
        ],
    )


def seed_general_context(
    sessions: pathlib.Path, cwd: pathlib.Path, origin: str
) -> pathlib.Path:
    """Resume an ordinary conversation that previously chose the shared connection."""
    session_id = str(uuid.uuid4())
    timestamp = "2026-01-02T03:04:05.000Z"
    path = sessions / f"2026-01-02T03-04-05-000Z_{session_id}.jsonl"
    profile_id = CONTEXT_IDS["context-a"]
    hostname = urlsplit(origin).hostname
    if not hostname:
        fail("The fixture origin has no hostname")
    entries = [
        {
            "type": "session",
            "version": 3,
            "id": session_id,
            "timestamp": timestamp,
            "cwd": str(cwd.resolve()),
        },
        {
            "type": "login_change",
            "id": uuid.uuid4().hex[:8],
            "parentId": None,
            "timestamp": timestamp,
            "contextName": profile_id,
            "tenant": hostname.split(".", 1)[0],
            "origin": origin,
            "namespace": "default",
            "loginBinding": {
                "projectRoot": str(cwd.resolve()),
                "profileId": profile_id,
                "origin": origin,
                "tenant": {"kind": "operating"},
            },
        },
    ]
    path.write_text("".join(json.dumps(entry) + "\n" for entry in entries))
    return path


def save_contexts(contexts: pathlib.Path, cwd: pathlib.Path, fixture: Fixture) -> None:
    """Seed synthetic saved contexts and the automatic scenario's project link."""
    for name in (
        ("context-a",)
        if fixture.scenario == "automatic-startup"
        else ("context-a", "context-b")
    ):
        values: Json = {
            "id": CONTEXT_IDS[name],
            "kind": "connection",
            "version": SAVED_CONNECTION_VERSION if fixture.shared_profiles else 4,
            "apiUrl": fixture.urls[name],
            "apiToken": fixture.state.tokens[name],
        }
        if name == "context-a":
            values["env"] = {"XCSH_REGION": "region-a"}
        if fixture.scenario == "missing-token" and name == "context-b":
            values.pop("apiToken")
        write_json(contexts / (CONTEXT_IDS[name] + ".json"), values)
    if uses_project_link(fixture.scenario, fixture.shared_profiles):
        local_contexts = cwd / ".xcsh/contexts"
        local_contexts.mkdir(parents=True, mode=0o700)
        write_json(
            local_contexts / (PROJECT_CONTEXT_ID + ".json"),
            {"id": PROJECT_CONTEXT_ID, "profileId": CONTEXT_IDS["context-a"]},
        )
        (local_contexts / "active_context").write_text(PROJECT_CONTEXT_ID)


def saved_startup_options(
    profile: pathlib.Path, cwd: pathlib.Path, fixture: Fixture
) -> list[str]:
    """Configure the selected saved connection through the installed layout."""
    if not has_saved_context(fixture.scenario):
        return []
    contexts = profile_directory(profile, shared_profiles=fixture.shared_profiles)
    pointer = startup_pointer(contexts, fixture.shared_profiles)
    origin = fixture.urls["context-a"]
    if fixture.shared_profiles:
        write_json(pointer, {"id": CONTEXT_IDS["context-a"], "origin": origin})
    else:
        pointer.write_text(CONTEXT_IDS["context-a"])
    if fixture.scenario == "explicit":
        return [
            "--login-profile" if fixture.shared_profiles else "--context",
            CONTEXT_A,
        ]
    if not fixture.shared_profiles:
        return []
    if fixture.scenario == "automatic-startup":
        remember_context(profile / "config/agent", cwd, origin)
        return []
    restored = seed_general_context(profile / "sessions", cwd, origin)
    return ["--session", str(restored)]


HOLMES_MAJOR_VERSION = 27
SCRIPTED_ANTHROPIC_TIERS = ("claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5")


def requires_interactive_family(version: str) -> bool:
    """Recognize artifacts that require a family for interactive turns."""
    major = version.removeprefix("xcsh/").partition(".")[0]
    return major.isascii() and major.isdecimal() and int(major) >= HOLMES_MAJOR_VERSION


def qualify_scripted_family(
    profile: pathlib.Path,
    fixture: Fixture,
    *,
    select_family: bool = False,
    config: Json | None = None,
) -> None:
    """Configure the loopback Messages catalog and its synthetic qualification receipts."""
    agent = profile / "config/agent"
    base = fixture.provider_url
    primary = base + "/v1"
    catalog = base + "/openai/v1"
    messages = base + "/anthropic"
    key = "synthetic-provider-key"
    transport_by_model = dict.fromkeys(SCRIPTED_ANTHROPIC_TIERS, "anthropic-messages")
    if select_family:
        transport_by_model.update(
            dict.fromkeys(
                ("gpt-6.2-luna", "gpt-6.2-terra", "gpt-6.2-sol"), "openai-responses"
            )
        )
    fixture.state.model_ids = list(transport_by_model)
    config_path = agent / "config.yml"
    if config is None:
        config = json.loads(config_path.read_text())
    if select_family:
        config.get("routing", {}).pop("defaultModelFamily", None)
    else:
        config["routing"] = {"defaultModelFamily": "litellm/anthropic"}
    config["modelProviderAllowlist"] = ["litellm", "anthropic"]
    write_json(config_path, config)
    write_json(
        agent / "models.yml",
        {
            "configVersion": 14,
            "providers": {
                "litellm": {
                    "baseUrl": primary,
                    "apiKey": key,
                    "api": "openai-completions",
                    "discovery": {
                        "type": "openai-compat",
                        "baseUrl": catalog,
                        "modelFamily": "gpt",
                    },
                },
                "anthropic": {
                    "baseUrl": messages,
                    "apiKey": key,
                    "api": "anthropic-messages",
                    "discovery": {
                        "type": "openai-compat",
                        "baseUrl": catalog,
                        "modelFamily": "claude",
                        "fallbackBaseUrl": primary,
                    },
                },
            },
        },
    )

    def binding(*parts: str) -> str:
        value = json.dumps(parts, separators=(",", ":")).encode()
        return hashlib.sha256(value).hexdigest()

    receipts = agent / "litellm-audit" / binding(primary, catalog, messages, key)
    receipts.mkdir(parents=True, mode=0o700, exist_ok=True)
    for model, transport in transport_by_model.items():
        write_json(
            receipts / (binding(model) + ".json"),
            {
                "id": model,
                "version": 1,
                "checkedAt": int(time.time() * 1000),
                "base": binding(catalog),
                "status": "agent",
                "transport": transport,
            },
        )


def make_profile(
    private: pathlib.Path,
    fixture: Fixture,
    executable: pathlib.Path,
    backend: str,
    tls: pathlib.Path,
    token: str | None,
    *,
    scripted_family: bool = False,
) -> tuple[pathlib.Path, pathlib.Path, dict[str, str], list[str]]:
    """Create a disposable profile containing only synthetic F5 configuration."""
    profile = private / "profile"
    agent = profile / "config/agent"
    cwd = profile / "project"
    for directory in (
        agent,
        cwd,
        profile / "sessions",
        profile / "bin",
        profile_directory(profile, shared_profiles=fixture.shared_profiles),
    ):
        directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    write_json(
        agent / "config.yml",
        {
            "startup": {"checkUpdate": False},
            "marketplace": {"autoUpdate": "off"},
            "memories": {"enabled": False},
            "theme": {"forceSlot": "dark"},
            "symbolPreset": "ascii",
        },
    )
    contexts = profile_directory(profile, shared_profiles=fixture.shared_profiles)
    save_contexts(contexts, cwd, fixture)
    env = {
        "PATH": str(profile / "bin") + ":" + os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(profile),
        "TERM": "xterm-256color",
        "LANG": "C.UTF-8",
        "PI_CODING_AGENT_DIR": str(agent),
        "PI_CONFIG_DIR": "config",
        "TMPDIR": str(profile),
        "NODE_EXTRA_CA_CERTS": str(tls / "certificate.pem"),
        "SHELL": "/bin/bash",
        "XCSH_API_URL": fixture.urls["inherited"],
        "XCSH_API_TOKEN": fixture.state.tokens["inherited"],
        "XCSH_NAMESPACE": "example-inherited",
        "XCSH_USERNAME": "synthetic-login",
        "XCSH_REGION": "inherited-region",
        "XCSH_STALE": "synthetic-stale",
        "XCSH_PLUGIN_GIT_TIMEOUT_MS": "1234",
        "XCSH_LOCALE": "en",
    }
    for kind in ("CONFIG", "CACHE", "DATA", "STATE"):
        env["XDG_" + kind + "_HOME"] = str(profile / ("xdg-" + kind.lower()))
    if fixture.scenario == "cached-shell":
        env.pop("XCSH_PLUGIN_GIT_TIMEOUT_MS")
    if fixture.scenario.startswith("environment"):
        env.update(
            XCSH_API_URL=fixture.urls["inherited"],
            XCSH_API_TOKEN=fixture.state.tokens["environment"],
            XCSH_NAMESPACE="example-env",
        )
        if fixture.scenario == "environment-missing-token":
            env.pop("XCSH_API_TOKEN")
        if fixture.scenario == "environment-name-guard":
            env["XCSH_LOGIN_PROFILE"] = CONTEXT_IDS["context-a"]
    elif fixture.scenario == "no-context":
        env = {k: v for k, v in env.items() if not k.startswith("XCSH_")}
    sentinel = profile / "bin/rg"
    sentinel.write_text(
        "#!/bin/sh\nprintf 'external rg invoked\\n' >> \"$HOME/external-rg.log\"\nexit 97\n"
    )
    sentinel.chmod(0o700)
    (cwd / "search.txt").write_text("needle " + fixture.state.search_marker + "\n")
    (cwd / "prime-marker.txt").write_text(fixture.state.cache_marker + "\n")
    args = [
        str(executable),
        "--no-extensions",
        "--no-skills",
        "--no-rules",
        "--no-lsp",
        "--no-title",
        "--no-memories",
        "--tools",
        "xcsh_api"
        if fixture.scenario in WORKSPACE_SCENARIOS
        or (fixture.shared_profiles and fixture.scenario == "automatic-startup")
        else "xcsh_login,xcsh_api,bash,grep",
        "--session-dir",
        str(profile / "sessions"),
    ]
    args.extend(saved_startup_options(profile, cwd, fixture))
    if scripted_family:
        qualify_scripted_family(profile, fixture)
    elif backend == "deterministic":
        env["ANTHROPIC_API_KEY"] = "synthetic-provider-key"
        write_json(
            agent / "models.yml",
            {
                "providers": {
                    "anthropic": {
                        "baseUrl": fixture.provider_url,
                        "apiKey": "synthetic-provider-key",
                    }
                }
            },
        )
        args += ["--provider", "anthropic", "--model", "claude-sonnet-4-5"]
    else:
        if token is None:
            fail("live credential missing at child handoff")
        env["OPENAI_CODEX_OAUTH_TOKEN"] = token
        args += [
            "--provider",
            "openai-codex",
            "--model",
            "gpt-6.1-sol",
            "--thinking",
            "high",
        ]
    return profile, cwd, env, args


def namespace_command(
    terminal: Terminal,
    fixture: Fixture,
    namespace: str = "default",
    guided: bool = False,
    manual: bool = False,
    cancel: bool = False,
    endpoint: str = "context-a",
) -> bool:
    """Drive a real explicit or guided namespace command and observe its immediate outcome."""
    terminal.settle()
    inventory = "/api/web/namespaces"
    status = fixture.state.auth_status
    expected = [] if fixture.tenant_closed else [(inventory, status)]
    if not fixture.tenant_closed and not cancel and (guided or status != HTTPStatus.OK):
        expected.append((f"{inventory}/{namespace}", status))
    terminal.paste_prompt("/namespace" + ("" if guided else " " + namespace))
    before = len(fixture.events.requests)
    provider_before = len(fixture.events.provider)
    terminal.send("\r")
    if guided:
        terminal.wait(
            lambda: "Refresh namespaces" in terminal.screen.text(), "namespace-selector"
        )
        terminal.capture("selector", required=("Session namespace",))
        if cancel:
            terminal.send("\x1b")
            terminal.wait(
                lambda: (
                    "Session namespace" not in terminal.screen.text()
                    and "127:example-old" in terminal.screen.text()
                ),
                "cancelled-selector",
            )
            terminal.capture(
                "cancelled",
                required=("127:example-old",),
                forbidden=("Session namespace",),
            )
            return expected_selection_requests(
                fixture, before, provider_before, endpoint, expected
            )
        if manual:
            terminal.send("manual-fixture-entry")
            terminal.wait(
                lambda: "No matching namespaces" in terminal.screen.text(),
                "namespace-manual-filter",
            )
            terminal.send("\t\x1b[B\r")
            terminal.wait(
                lambda: "Enter exact namespace name" in terminal.screen.text(),
                "manual-namespace-input",
            )
            terminal.capture(
                "manual-input",
                required=(
                    "Enter exact namespace name",
                    "Verify and apply to this session",
                ),
            )
            terminal.send(namespace + "\r")
        else:
            terminal.send(namespace)
            terminal.wait(
                lambda: (
                    f"Search namespaces: {namespace}" in terminal.screen.text()
                    and any(
                        row.strip(" │|\u276f>").partition(" · ")[0] == namespace
                        for row in terminal.screen.text().splitlines()
                        if row.lstrip().startswith(("│", "|"))
                    )
                ),
                "namespace-matching-row",
            )
            terminal.send("\r")
    if fixture.tenant_closed or status != HTTPStatus.OK:
        guidance = (f"Could not verify namespace {namespace}", CONTEXT_REQUIRED)
        terminal.wait(
            lambda: any(message in terminal.screen.text() for message in guidance),
            "namespace-verification-rejected",
        )
        if CONTEXT_REQUIRED in terminal.screen.text():
            expected = []
        terminal.capture_selection("selection-retained", namespace)
    else:
        terminal.wait(
            lambda: (
                len(fixture.events.requests) >= before + len(expected)
                and all(
                    r.get("status") is not None
                    for r in fixture.events.requests[before:]
                )
            ),
            "namespace-verification",
        )
        terminal.capture_selection("selected", namespace, "Namespace " + namespace)
    return expected_selection_requests(
        fixture, before, provider_before, endpoint, expected
    )


def expected_selection_requests(
    fixture: Fixture,
    before: int,
    provider_before: int,
    endpoint: str,
    expected: list[tuple[str, int]],
) -> bool:
    """Require the expected authenticated verification reads in order."""
    if len(fixture.events.provider) != provider_before:
        return False
    requests = fixture.events.requests[before:]
    return [
        (request["path"], request.get("status")) for request in requests
    ] == expected and all(
        request["endpoint"] == endpoint
        and request["method"] == "GET"
        and request["credentialMatches"]
        for request in requests
    )


def expected_for(scenario: str, fixture: Fixture) -> Json:
    """Create the scenario oracle independently of assistant completion text."""
    namespace: str | None = "default"
    context: str | None = "context-a"
    status: int | None = 200
    if scenario in ("explicit", "cancelled", "nonexistent"):
        namespace = "example-old"
    if scenario in ("transition", "cached-shell"):
        namespace, context = "example-b", "context-b"
    if scenario.startswith("environment"):
        namespace, context = "example-env", None
    if scenario == "no-context":
        namespace, context, status = None, None, None
    if scenario in ("environment-name-guard", "environment-missing-token"):
        status = None
    if scenario in ("offline", "timeout", "refused"):
        status = 0
    if scenario.startswith("http-"):
        status = int(scenario.split("-")[1])
    search = scenario.startswith("search-")
    workspace = scenario in WORKSPACE_SCENARIOS or (
        fixture.shared_profiles
        and scenario == "automatic-startup"
        and fixture.workspace_active
    )
    expected: Json = {
        "assistantModels": fixture.state.model_ids,
        "tools": ["xcsh_api"]
        if workspace
        else ["xcsh_login", "bash", "grep" if search else "xcsh_api"],
        "workspace": workspace,
        "namespace": namespace,
        "context": context,
        "profileId": PROJECT_CONTEXT_ID
        if context == "context-a"
        and uses_project_link(scenario, fixture.shared_profiles)
        else CONTEXT_IDS.get(context or ""),
        "status": status,
        "markers": []
        if search or status != HTTPStatus.OK or scenario == "empty"
        else fixture.state.markers,
        "requestCount": 0
        if search or status is None or scenario in ("refused", "offline")
        else 2
        if status in (429, 503)
        else 1,
        "empty": scenario == "empty",
        "endpoint": "environment" if scenario.startswith("environment") else context,
    }
    if search:
        expected.update(
            grep=scenario[7:],
            searchMarker=fixture.state.search_marker,
            grepPattern="needle"
            if scenario == "search-match"
            else "absent-pattern"
            if scenario == "search-no-match"
            else "[",
            grepPath="search.txt",
        )
    if scenario == "environment-name-guard":
        expected["guard"] = CONTEXT_IDS["context-a"]
    expected["plugin"] = scenario.startswith("plugin-")
    expected["bang"] = scenario in ("cached-shell", "override")
    if scenario == "missing-token":
        expected["invalidProfile"] = True
    if scenario in ("auth-error", "offline"):
        expected["authStatus"] = "auth_error"
    if scenario == "timeout":
        expected["backendStatuses"] = [None]
    if context:
        expected["shellValues"] = [
            "NS=" + (namespace or ""),
            "LOGIN=unset",
            "STALE=unset",
            "TIMEOUT=1234",
            "REGION=" + ("region-a" if context == "context-a" else "unset"),
        ]
    if not search and status is not None:
        endpoint = (
            fixture.urls["inherited"]
            if scenario.startswith("environment")
            else fixture.urls[context or "context-a"]
        )
        expected["url"] = endpoint + API_PATH.replace("{namespace}", namespace or "")
    if scenario == "timeout":
        expected["timeout"] = True
    return expected
