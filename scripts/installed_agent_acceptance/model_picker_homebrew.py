"""Verify one published Homebrew model picker release on the managed ARM64 Mac."""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from .common import AcceptanceError, Json, digest, fail, require
from .terminal import Terminal

REPO = "f5-sales-demo/xcsh"
BREW = "/opt/homebrew/bin/brew"
CASK = "f5-sales-demo/tap/xcsh"
LAUNCHER = Path("/opt/homebrew/bin/xcsh")
CASKROOM = Path("/opt/homebrew/Caskroom/xcsh")
CLI = "xcsh-darwin-arm64"
NATIVE = "pi_natives.darwin-arm64.node"
FLAGS = [
    "--no-memories",
    "--no-tools",
    "--no-extensions",
    "--no-skills",
    "--no-rules",
    "--no-title",
]
APPLY = "Apply to this conversation and save as default"
MARKER = "PICKER_PASSTHROUGH_OK"
SELECTED = re.compile(r"[\u276f>\uf054] +(Anthropic|OpenAI)(?:\s|$)")
ANTHROPIC = "Anthropic · LiteLLM"
OPENAI = "OpenAI · LiteLLM"
PROVIDERS = """
data = YAML.safe_load(File.read(ARGV[0]), aliases: true)
data["providers"].select! { |name, _| %w[litellm anthropic].include?(name) }
File.write(ARGV[1], YAML.dump(data))
"""


def run(
    args: list[str],
    *,
    timeout: float = 60,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Capture child output privately and let the caller classify it."""
    return subprocess.run(  # noqa: S603 - fixed tools and structured arguments
        args,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
        cwd=cwd,
        env=env,
    )


def checked(
    args: list[str],
    stage: str,
    *,
    timeout: float = 60,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
) -> str:
    """Report the current stage without printing the private child output."""
    result = run(args, timeout=timeout, cwd=cwd, env=env)
    require(result.returncode == 0, stage)
    return result.stdout


def installed_version() -> str | None:
    """Read the selected xcsh cask version according to Homebrew."""
    result = run([BREW, "list", "--cask", "--versions", "xcsh"])
    match = re.fullmatch(r"xcsh (\d+\.\d+\.\d+)\s*", result.stdout)
    return match.group(1) if result.returncode == 0 and match else None


def resolve_install(result: subprocess.CompletedProcess[str], version: str) -> str:
    """Allow a busy mount to settle only when the exact cask appears."""
    if result.returncode == 0:
        return "Homebrew install"
    require("Resource busy" in result.stdout + result.stderr, "Homebrew install failed")
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if installed_version() == version:
            return "concurrent installation"
        time.sleep(1)
    return fail("Homebrew reported Resource busy and the requested cask did not appear")


def install(version: str) -> str:
    """Select the approved cask whose version matches the published release."""
    current = installed_version()
    if current == version:
        return "existing Homebrew installation"

    def tap_version() -> str:
        info = json.loads(
            checked(
                [BREW, "info", "--cask", "--json=v2", CASK],
                "Homebrew cask lookup failed",
            )
        )
        return info["casks"][0]["version"]

    if tap_version() != version:
        checked([BREW, "update", "--quiet"], "Homebrew tap refresh failed", timeout=180)
    require(
        tap_version() == version, "Official tap does not offer the requested release"
    )
    action = "upgrade" if current else "install"
    result = run(
        [BREW, action, "--cask", CASK],
        timeout=600,
        env={**os.environ, "HOMEBREW_NO_AUTO_UPDATE": "1"},
    )
    return resolve_install(result, version)


def verify_release_files(manifest: Json, version: str, paths: dict[str, Path]) -> None:
    """Bind installed files to the immutable release manifest."""
    require(
        manifest.get("arch") == "arm64" and manifest.get("version") == version,
        "Published provenance does not match the requested ARM64 release",
    )
    files = manifest.get("files", [])
    by_name = {entry["name"]: entry for entry in files}
    require(
        len(files) == len(by_name) and by_name.keys() == paths.keys(),
        "Published Homebrew file inventory is unexpected",
    )
    for name, path in paths.items():
        require(
            path.is_file() and digest(path) == by_name[name].get("sha256"),
            f"Installed digest differs for {name}",
        )


def verify_install(version: str, manifest: Json) -> None:
    """Verify the exact Homebrew executable before launching it."""
    app = CASKROOM / version / "xcsh.app"
    binary = app / "Contents" / "MacOS" / CLI
    require(installed_version() == version, "Homebrew installed a different version")
    require(
        shutil.which("xcsh") == str(LAUNCHER) and LAUNCHER.resolve() == binary,
        "xcsh does not resolve to the expected Homebrew app",
    )
    verify_release_files(
        manifest, version, {CLI: binary, NATIVE: app / "Contents" / "libexec" / NATIVE}
    )
    checked(
        ["/usr/bin/codesign", "--verify", "--strict", "--deep", str(app)],
        "Installed app signature check failed",
    )
    checked(
        ["/usr/bin/xcrun", "stapler", "validate", str(app)],
        "Installed app notarization check failed",
    )
    checked(
        ["/usr/sbin/spctl", "--assess", "--type", "execute", str(app)],
        "Gatekeeper rejected the Homebrew app",
    )
    output = checked([str(LAUNCHER), "--version"], "Installed version command failed")
    require(
        output.strip() == f"xcsh/{version}",
        "Executable reported a different release version",
    )


def seed_profile(source: Path, profile: Path) -> None:
    """Copy only the LiteLLM configuration and qualification evidence."""
    profile.mkdir(mode=0o700)
    model_file = profile / "models.yml"
    checked(
        [
            "/usr/bin/ruby",
            "-ryaml",
            "-e",
            PROVIDERS,
            str(source / "models.yml"),
            str(model_file),
        ],
        "Configured LiteLLM models could not be read",
    )
    model_file.chmod(0o600)
    shutil.copytree(source / "litellm-audit", profile / "litellm-audit")
    (profile / "config.yml").write_text(
        "modelProviderAllowlist:\n  - litellm\n  - anthropic\n"
    )


def has_summary(screen: str, label: str) -> bool:
    """Check both the active conversation and saved default on the current screen."""
    return (
        f"This conversation · {label} · Auto" in screen
        and f"Saved for new conversations · {label}" in screen
    )


def open_picker(terminal: Terminal) -> None:
    """Use the slash command from the editor and wait for the provider choices."""
    terminal.send("/model")
    terminal.settle(0.15)
    terminal.send("\r")
    terminal.wait(
        lambda: (
            "Model providers" in terminal.screen.text()
            and "Open /login" in terminal.screen.text()
            and "LiteLLM" in terminal.screen.text()
            and "Saved for new conversations" in terminal.screen.text()
        ),
        "/model provider choices",
    )


def preview(terminal: Terminal, label: str) -> str:
    """Open the gateway row and inspect one curated family."""
    terminal.send("\r")
    terminal.wait(
        lambda: (
            "Anthropic" in terminal.screen.text()
            and "OpenAI" in terminal.screen.text()
            and "Model providers" not in terminal.screen.text()
        ),
        "LiteLLM family choices",
    )
    family_name = label.split(" · ", maxsplit=1)[0]
    for _ in range(3):
        selected = SELECTED.search(terminal.screen.text())
        if selected and selected[1] == family_name:
            break
        terminal.send("\x1b[B")
        terminal.settle(0.15)
    else:
        fail(f"{label} did not receive picker focus")
    terminal.send("\r")

    def ready() -> bool:
        text = terminal.screen.text()
        if "Check routes again" in text:
            fail(f"{label} has a route qualification error")
        return APPLY in text and "Routing mode · Auto" in text

    terminal.wait(ready, f"{label} preview", seconds=40)
    return terminal.screen.text()


def verify_persistence(profile: Path, family: str) -> None:
    """Bind the UI summary to the settings and latest persisted routing state."""
    saved = checked(
        [
            "/usr/bin/ruby",
            "-ryaml",
            "-e",
            "print YAML.safe_load(File.read(ARGV[0])).dig('routing', 'defaultModelFamily')",
            str(profile / "config.yml"),
        ],
        "Saved family setting could not be read",
    )
    require(
        saved == family, "Saved family on disk differs from the confirmed selection"
    )
    journals = list((profile / "sessions").rglob("*.jsonl"))
    require(len(journals) == 1, "Expected exactly one conversation journal")
    events = [
        entry["data"]["state"].get("modelFamily")
        for line in journals[0].read_text().splitlines()
        if (entry := json.loads(line)).get("customType") == "routing_event"
        and entry["data"].get("type") == "routing_family_state"
    ]
    last = events[-1] if events else None
    require(
        last and last["id"] == family, "Conversation journal lacks the confirmed family"
    )


def apply_family(terminal: Terminal, label: str) -> None:
    """Confirm the preview and reopen the picker after the committed acknowledgement."""
    terminal.send("\r")
    terminal.wait(
        lambda: (
            f"{label} applied and saved as default." in terminal.screen.text()
            and "Model providers" not in terminal.screen.text()
        ),
        f"{label} Apply",
        seconds=40,
    )
    open_picker(terminal)
    terminal.wait(
        lambda: has_summary(terminal.screen.text(), label), f"{label} committed summary"
    )


def check_picker(profile: Path, root: Path, env: dict[str, str], launcher: Path) -> str:
    """Verify both Apply flows, durable settings and a fresh process resume."""
    terminal_args = [str(launcher), *FLAGS]
    with contextlib.closing(
        Terminal(terminal_args, env, root, root, columns=110, rows=36)
    ) as terminal:
        terminal.wait(
            lambda: "0%" in terminal.screen.text(), "initial editor", seconds=45
        )
        open_picker(terminal)
        sonnet = None
        for label, family in (
            (ANTHROPIC, "litellm/anthropic"),
            (OPENAI, "litellm/openai"),
        ):
            screen = preview(terminal, label)
            if label == ANTHROPIC:
                route = re.search(
                    r"((?:anthropic|litellm)/claude-sonnet-[\w.-]+)\s*·\s*anthropic-messages",
                    screen,
                )
                require(
                    route
                    and "Classify intent when needed" in screen
                    and "Opus" in screen,
                    "Anthropic tier preview is incomplete",
                )
                sonnet = route[1] if route else None
            else:
                tiers = re.findall(
                    r"litellm/[\w.-]+-(luna|terra|sol)\s*·\s*openai-(?:completions|responses)",
                    screen,
                )
                require(
                    set(tiers) == {"luna", "terra", "sol"},
                    "OpenAI tier preview is incomplete",
                )
            apply_family(terminal, label)
            verify_persistence(profile, family)
            print(f"PASS {label} preview, Apply, and persistence", flush=True)
    with contextlib.closing(
        Terminal([*terminal_args, "--continue"], env, root, root, columns=110, rows=36)
    ) as terminal:
        terminal.wait(
            lambda: "0%" in terminal.screen.text(), "resumed editor", seconds=45
        )
        open_picker(terminal)
        terminal.wait(
            lambda: has_summary(terminal.screen.text(), OPENAI),
            "resumed family summary",
        )
    print("PASS family restored in a new process", flush=True)
    require(sonnet, "Anthropic Messages route was not resolved")
    return str(sonnet)


def check_litellm(source: Path, launcher: Path = LAUNCHER) -> None:
    """Run live smoke against an isolated session and remove private output afterwards."""
    with tempfile.TemporaryDirectory(prefix="xcsh-homebrew-model-picker-") as scratch:
        root = Path(scratch)
        profile = root / "agent"
        seed_profile(source, profile)
        allowed = {
            "HOME",
            "PATH",
            "TMPDIR",
            "USER",
            "LOGNAME",
            "LANG",
            "LC_ALL",
            "HTTPS_PROXY",
            "NO_PROXY",
            "SSL_CERT_FILE",
        }
        env = {
            key: value
            for key, value in os.environ.items()
            if key in allowed or key.startswith("LITELLM_")
        }
        env.update(TERM="xterm-256color", PI_CODING_AGENT_DIR=str(profile))
        sonnet = check_picker(profile, root, env, launcher)
        answer = checked(
            [
                str(launcher),
                *FLAGS,
                "--no-session",
                "--model",
                sonnet,
                "--print",
                f"Reply with exactly {MARKER}.",
            ],
            "Anthropic Messages passthrough request failed",
            cwd=root,
            env=env,
            timeout=60,
        )
        clean = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", answer)
        require(
            any(line.strip() == MARKER for line in clean.splitlines()),
            "Anthropic Messages reply lacked the expected marker",
        )
        print("PASS Anthropic Messages passthrough", flush=True)


def main() -> int:
    """Run the required release acceptance phases and return one result."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--tag", required=True, help="Exact published release, for example v26.28.1."
    )
    parser.add_argument(
        "--agent-dir",
        type=Path,
        default=Path(
            os.getenv("PI_CODING_AGENT_DIR") or Path.home() / ".xcsh" / "agent"
        ),
    )
    args = parser.parse_args()
    stage = "release provenance"
    try:
        require(
            platform.system() == "Darwin" and platform.machine() == "arm64",
            "Use the ARM64 MacBook",
        )
        require(
            re.fullmatch(r"v\d+\.\d+\.\d+", args.tag),
            "Specify an exact stable release tag",
        )
        release = json.loads(
            checked(
                [
                    "gh",
                    "release",
                    "view",
                    args.tag,
                    "--repo",
                    REPO,
                    "--json",
                    "tagName,isDraft,isPrerelease,isImmutable",
                ],
                "Published release lookup failed",
            )
        )
        require(
            release["tagName"] == args.tag
            and release["isImmutable"]
            and not release["isDraft"]
            and not release["isPrerelease"],
            "Expected an immutable published stable release",
        )
        manifest = json.loads(
            checked(
                [
                    "gh",
                    "release",
                    "download",
                    args.tag,
                    "--repo",
                    REPO,
                    "--pattern",
                    f"{CLI}.homebrew.provenance.json",
                    "--output",
                    "-",
                ],
                "Homebrew release provenance download failed",
            )
        )
        version = args.tag[1:]
        require(
            manifest.get("version") == version and manifest.get("arch") == "arm64",
            "Published Homebrew provenance does not match the requested release",
        )
        stage = "Homebrew installation"
        outcome = install(version)
        stage = "installed app verification"
        verify_install(version, manifest)
        print(f"PASS {args.tag} {outcome} and signed app provenance", flush=True)
        stage = "live picker and passthrough"
        check_litellm(args.agent_dir.expanduser())
    except AcceptanceError as error:
        print(f"FAIL {stage} · {error}", file=sys.stderr)
        return 1
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        subprocess.SubprocessError,
    ) as error:
        print(f"FAIL {stage} · {type(error).__name__}", file=sys.stderr)
        return 1
    print("PASS Homebrew model picker release verification")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
