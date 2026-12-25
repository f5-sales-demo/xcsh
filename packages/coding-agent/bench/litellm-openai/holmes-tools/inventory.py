# ruff: noqa: INP001
"""Capture the pinned first-party tool inventory without sending a model prompt."""

from __future__ import annotations

import argparse
import ast
import io
import json
import os
import re
import selectors
import shutil
import subprocess
import tarfile
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from hashlib import file_digest, sha256
from pathlib import Path
from typing import IO, Any

JSON = dict[str, Any]

RELEASE = "v26.23.3"
SOURCE = "packages/coding-agent/src"
CATALOG = f"{SOURCE}/extensibility/plugins/marketplace"
FACTORIES = f"{SOURCE}/tools/index.ts"
CONSOLE_CATALOG = f"{SOURCE}/internal-urls/console-inventory.generated.json"
CONDITIONS = {
    "ast_edit": "astEdit.enabled; may follow edit",
    "ast_grep": "astGrep.enabled; may follow grep",
    "bash": "python.toolMode allows shell",
    "browser": "browser.enabled; host browser or bridge",
    "calc": "calc.enabled",
    "cancel_job": "background jobs enabled",
    "checkpoint": "checkpoint.enabled; top-level session",
    "debug": "debug.enabled",
    "find": "find.enabled",
    "generate_image": "enabled image provider and credentials",
    "get_page_context": "browser extension bridge connected",
    "grep": "grep.enabled",
    "herdr_terminal": "bundled extension; paired Herdr session",
    "inspect_image": "inspectImage.enabled; supported image model",
    "lsp": "lsp.enabled; LSP allowed by caller; language server for operations",
    "notebook": "notebook.enabled",
    "poll": "background jobs enabled",
    "python": "python.toolMode allows Python; ready Python runtime",
    "render_mermaid": "renderMermaid.enabled",
    "report_finding": "explicit selection or review subagent",
    "report_tool_issue": "explicit selection or auto QA",
    "resolve": "deferrable tools present",
    "rewind": "checkpoint.enabled; top-level session with checkpoint",
    "search_tool_bm25": "context.loadingMode progressive",
    "ssh": "explicit SSH policy; trusted destination for operations",
    "submit_result": "explicit selection or structured-result subagent",
    "task": "below task.maxRecursionDepth",
    "todo_write": "todo.enabled; no required submit_result",
    "web_search": "web_search.enabled; allowed provider search mode",
    "xcsh_ai_assistant": "explicit selection; XC identity",
    "xcsh_api": "XC identity for API operations",
    "xcsh_backup": "explicit selection; XC identity and local destination",
    "xcsh_blindfold": "XC identity for encryption",
    "xcsh_context": "active or saved XC identity for context operations",
    "xcsh_tenant_quotas": "active verified XC identity",
    "xc_configuration_guidance": "product configuration reference available",
}
# Capture registration only. Attack-oriented entrypoints stay on the source-only path.
SOURCE_ONLY = {"artex"}


def git(repo: Path, *args: str) -> bytes:
    """Read the selected repository through the local Git executable."""
    executable = shutil.which("git")
    if not executable:
        msg = "Git is unavailable"
        raise RuntimeError(msg)
    return subprocess.check_output([executable, "-C", str(repo), *args])  # noqa: S603


def show(repo: Path, commit: str, path: str) -> str:
    """Read one pinned source blob."""
    return git(repo, "show", f"{commit}:{path}").decode()


def canonical(value: object) -> bytes:
    """Serialize a schema in stable key order."""
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode()


def factories(source: str, registry: str) -> list[str]:
    """Read factory keys from the named release registry."""
    block = re.search(
        rf"^export const {registry}[^\n]+ = \{{\n(.*?)^\}};",
        source,
        re.MULTILINE | re.DOTALL,
    )
    if not block:
        msg = f"Missing release registry {registry}"
        raise ValueError(msg)
    return re.findall(r"^\t([a-z_0-9]+):", block[1], re.MULTILINE)


def embedded_catalog(source: str) -> bytes:
    """Decode the generated string literal without executing TypeScript."""
    literal = re.fullmatch(
        r"const builtinMarketplaceSnapshot\s*=\s*(.+);\s*export default builtinMarketplaceSnapshot;\s*",
        source,
    )
    if literal:
        decoded = ast.literal_eval(literal[1])
        if isinstance(decoded, str):
            return decoded.encode()
    msg = "Unrecognized embedded marketplace snapshot"
    raise ValueError(msg)


def session(
    launcher: Path,
    *,
    config: JSON | None = None,
    tools: list[str] | None = None,
    extensions: tuple[Path, ...] = (),
    use_bundled: bool = False,
) -> JSON:
    """Return names, descriptions and schema digests from an isolated RPC session."""
    with tempfile.TemporaryDirectory(prefix="xcsh-tool-registry-") as directory:
        profile = Path(directory)
        if config:
            (profile / "config.yml").write_text(json.dumps(config), encoding="utf-8")
        command = [
            str(launcher),
            "--mode",
            "rpc",
            "--no-session",
            "--no-rules",
            "--no-skills",
            "--no-memories",
        ]
        if not use_bundled:
            command.append("--no-extensions")
        if tools:
            command.extend(["--tools", ",".join(tools)])
        for extension in extensions:
            command.extend(["--extension", str(extension)])
        with subprocess.Popen(  # noqa: S603 - Explicit release executable and pinned extension paths.
            command,
            cwd=profile,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env={
                "HOME": directory,
                "PATH": "/opt/homebrew/bin:/usr/bin:/bin",
                "PI_CODING_AGENT_DIR": directory,
                "OPENAI_API_KEY": "synthetic-no-model-request",
            },
        ) as child:
            try:
                if child.stdin is None or child.stdout is None:
                    msg = "RPC streams unavailable"
                    raise RuntimeError(msg)
                child.stdin.write(b'{"type":"get_state","id":"inventory"}\n')
                child.stdin.flush()
                data = registration_response(child.stdout)
            finally:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
        return observe_state(data)


def observe_state(data: JSON) -> JSON:
    """Capture the session's model-facing tool set before any model request."""
    tools = {tool["name"]: tool for tool in data["dumpTools"]}
    if len(tools) != len(data["dumpTools"]):
        msg = "Duplicate model-visible tool name in RPC state"
        raise ValueError(msg)
    return {
        "registered": sorted(data["registeredToolNames"]),
        "discoverable": (
            sorted(data["discoverableToolNames"])
            if "discoverableToolNames" in data
            else None
        ),
        "active": sorted(data["activeToolNames"]),
        "descriptions": {name: tool["description"] for name, tool in tools.items()},
        "schemas": {
            name: sha256(canonical(tool["parameters"])).hexdigest()
            for name, tool in tools.items()
        },
    }


def registration_response(stdout: IO[bytes]) -> JSON:
    """Wait for a complete RPC response while keeping stdin open."""
    deadline = time.monotonic() + 60
    pending = b""
    with selectors.DefaultSelector() as selector:
        selector.register(stdout, selectors.EVENT_READ)
        while selector.select(max(0, deadline - time.monotonic())):
            if time.monotonic() >= deadline:
                break
            chunk = os.read(stdout.fileno(), 65536)
            if not chunk:
                break
            lines = (pending + chunk).split(b"\n")
            pending = lines.pop()
            for line in lines:
                try:
                    event = json.loads(line)
                except (UnicodeDecodeError, json.JSONDecodeError):
                    continue
                if event.get("id") == "inventory" and event.get("success"):
                    return event["data"]
    msg = "RPC registration probe returned no successful response"
    raise RuntimeError(msg)


def verified_marketplace(
    xcsh: Path, marketplace: Path, release: str
) -> tuple[JSON, JSON]:
    """Bind the embedded catalog to the pinned upstream Git object."""
    provenance = json.loads(
        show(xcsh, release, f"{CATALOG}/builtin-marketplace.provenance.json")
    )
    raw = git(marketplace, "show", f"{provenance['commit']}:{provenance['sourcePath']}")
    embedded = embedded_catalog(
        show(xcsh, release, f"{CATALOG}/builtin-marketplace-snapshot.ts")
    )
    if sha256(raw).hexdigest() != provenance["sha256"] or raw != embedded:
        msg = "Marketplace pin differs from the embedded release catalog"
        raise ValueError(msg)
    return provenance, json.loads(raw)


def source_delta(xcsh: Path, commit: str, release_factories: set[str]) -> JSON:
    """Report source changes separately from installed observations."""
    registry = show(xcsh, commit, FACTORIES)
    current = set(factories(registry, "BUILTIN_TOOLS")) | set(
        factories(registry, "HIDDEN_TOOLS")
    )
    marketplace = json.loads(
        show(xcsh, commit, f"{CATALOG}/builtin-marketplace.provenance.json")
    )
    return {
        "commit": commit,
        "factories_added": sorted(current - release_factories),
        "factories_removed": sorted(release_factories - current),
        "marketplace_commit": marketplace["commit"],
        "marketplace_catalog_sha256": marketplace["sha256"],
    }


def console_inventory(xcsh: Path, commit: str) -> JSON:
    """Inventory each Console destination from its source-pinned dispatch catalog."""
    if not git(xcsh, "ls-tree", commit, "--", CONSOLE_CATALOG):
        return {"source": CONSOLE_CATALOG, "sha256": None, "destinations": []}
    raw = git(xcsh, "show", f"{commit}:{CONSOLE_CATALOG}")
    routes = json.loads(raw)
    ids = {route["id"] for route in routes}
    if len(ids) != len(routes):
        msg = "Duplicate Console route ID in the inventory catalog"
        raise ValueError(msg)
    destinations = [
        {
            "id": route["id"],
            "label": route["label"],
            "workspace": route["workspace"],
            "breadcrumbs": route["breadcrumbs"],
            "aliases": route.get("aliases", []),
            "scope": route["scope"],
            "reader": route.get("reader"),
            "unavailable": route.get("unavailable"),
        }
        for route in sorted(routes, key=lambda route: route["id"])
    ]
    return {
        "source": CONSOLE_CATALOG,
        "sha256": sha256(raw).hexdigest(),
        "destinations": destinations,
    }


def release_inventory(
    xcsh: Path,
    marketplace: Path,
    launcher: Path,
    release: str,
    source: str,
    compare: tuple[str, ...] = (),
) -> JSON:
    """Reconcile pinned source factories and plugins with observed registration."""
    release_commit = (
        git(xcsh, "rev-parse", "--verify", f"refs/tags/{release}^{{commit}}")
        .decode()
        .strip()
    )
    source_commit = (
        git(xcsh, "rev-parse", "--verify", f"{source}^{{commit}}").decode().strip()
    )
    registry = show(xcsh, release_commit, FACTORIES)
    builtin = factories(registry, "BUILTIN_TOOLS")
    hidden = factories(registry, "HIDDEN_TOOLS")
    provenance, catalog = verified_marketplace(xcsh, marketplace, release_commit)
    version = subprocess.check_output(  # noqa: S603 - Explicit release executable.
        [launcher, "--version"], text=True
    ).strip()
    if version != f"xcsh/{release.removeprefix('v')}":
        msg = f"Expected the {release} release launcher, got {version}"
        raise ValueError(msg)
    observations = observe_release(launcher, builtin, hidden)
    with launcher.open("rb") as executable:
        launcher_sha256 = file_digest(executable, "sha256").hexdigest()
    source_refs = dict.fromkeys((release_commit, source_commit))
    source_refs.update(
        dict.fromkeys(
            git(xcsh, "rev-parse", "--verify", f"{ref}^{{commit}}").decode().strip()
            for ref in compare
        )
    )
    return {
        "format": 2,
        "release": {
            "version": version,
            "commit": release_commit,
            "launcher_sha256": launcher_sha256,
        },
        "console_catalogs": {
            commit: console_inventory(xcsh, commit) for commit in source_refs
        },
        "source": source_delta(xcsh, source_commit, set(builtin) | set(hidden)),
        "marketplace": {
            "commit": provenance["commit"],
            "catalog_sha256": provenance["sha256"],
        },
        "xcsh_tools": core_tools(builtin, hidden, observations),
        "plugins": observe_plugins(
            marketplace,
            provenance["commit"],
            launcher,
            catalog["plugins"],
            observations,
        ),
    }


def observe_release(
    launcher: Path, builtin: list[str], hidden: list[str]
) -> dict[str, JSON]:
    """Probe the registration profiles with the pinned release launcher."""
    profiles: dict[str, JSON] = {
        "progressive": {},
        "eager": {"config": {"context": {"loadingMode": "eager"}}},
        "explicit": {
            "tools": [*builtin, *hidden, "generate_image"],
            "config": {
                "checkpoint": {"enabled": True},
                "lsp": {"enabled": True},
                "async": {"enabled": True},
                "interactions": {"waitingInDefault": True},
            },
        },
        "bundled": {
            "use_bundled": True,
            "config": {"context": {"loadingMode": "eager"}},
        },
    }
    with ThreadPoolExecutor(max_workers=3) as executor:
        pending = {
            name: executor.submit(session, launcher, **args)
            for name, args in profiles.items()
        }
        return {name: job.result() for name, job in pending.items()}


def core_tools(
    builtin: list[str], hidden: list[str], observations: dict[str, JSON]
) -> list[JSON]:
    """Classify source factories and additional bundled runtime registrations."""
    tools = []
    aliases = {"browser": "puppeteer"}
    observed = {name for obs in observations.values() for name in obs["registered"]}
    observed.add("herdr_terminal")
    for name in [
        *builtin,
        *hidden,
        *sorted(observed - set(builtin) - set(hidden) - set(aliases.values())),
    ]:
        runtime = aliases.get(name, name)
        origin = (
            "builtin" if name in builtin else "hidden" if name in hidden else "bundled"
        )
        tools.append(
            {
                "id": f"xcsh/{name}",
                "name": runtime,
                "origin": origin,
                "source": (
                    f"{SOURCE}/extensibility/extensions/bundled/herdr-terminal.ts"
                    if name == "herdr_terminal"
                    else FACTORIES
                    if origin != "bundled"
                    else f"{SOURCE}/sdk.ts"
                ),
                "activation": CONDITIONS.get(
                    name, "registered subject to session tool scope"
                ),
                "registered_in": [
                    p for p, obs in observations.items() if runtime in obs["registered"]
                ],
                "active_in": [
                    p for p, obs in observations.items() if runtime in obs["active"]
                ],
                **discovery_profiles(observations, runtime),
                "schema_sha256": {
                    p: obs["schemas"][runtime]
                    for p, obs in observations.items()
                    if runtime in obs["schemas"]
                },
                "description": {
                    p: obs["descriptions"][runtime]
                    for p, obs in observations.items()
                    if runtime in obs["descriptions"]
                },
            }
        )
    return tools


def discovery_profiles(observations: dict[str, JSON], name: str) -> JSON:
    """Keep older RPC profiles without discoverability evidence distinguishable."""
    reported = {
        profile: obs["discoverable"]
        for profile, obs in observations.items()
        if obs.get("discoverable") is not None
    }
    return {
        "discoverability_observed_in": list(reported),
        "discoverable_in": [
            profile for profile, names in reported.items() if name in names
        ],
    }


def observe_plugins(
    marketplace: Path,
    commit: str,
    launcher: Path,
    entries: list[JSON],
    baseline: dict[str, JSON],
) -> list[JSON]:
    """Run each catalog entry in its own isolated registration session."""
    with tempfile.TemporaryDirectory(prefix="xcsh-marketplace-source-") as directory:
        root = Path(directory)
        archive = git(marketplace, "archive", commit, "plugins")
        with tarfile.open(fileobj=io.BytesIO(archive)) as packaged:
            packaged.extractall(root, filter="data")
        with ThreadPoolExecutor(max_workers=3) as executor:
            pending = [
                executor.submit(plugin_inventory, root, entry, launcher, baseline)
                for entry in entries
            ]
            return [job.result() for job in pending]


def plugin_inventory(
    root: Path, entry: JSON, launcher: Path, baseline: dict[str, JSON]
) -> JSON:
    """Observe registration from the catalogued plugin entrypoints in isolation."""
    name = entry["name"]
    path = root / entry["source"].removeprefix("./")
    manifest = path / ".xcsh-plugin" / "plugin.json"
    config = (
        json.loads(manifest.read_text(encoding="utf-8")) if manifest.is_file() else {}
    )
    package = json.loads((path / "package.json").read_text(encoding="utf-8"))
    extensions = list(
        dict.fromkeys(
            entry.get("extensions", [])
            + config.get("extensions", [])
            + package.get("xcsh", {}).get("extensions", [])
        )
    )
    commands = sorted(
        str(file.relative_to(path)) for file in (path / "commands").rglob("*.md")
    )
    entry_digests = {
        extension: sha256((path / extension).read_bytes()).hexdigest()
        for extension in extensions
    }
    requirements = entry.get("lifecycle", {}).get("requirements", [])
    record = {
        "name": name,
        "version": entry["version"],
        "source": entry["source"],
        "requirements": requirements,
        "entrypoints": entry_digests,
        "command_files": commands,
        "tools": [],
    }
    if not extensions:
        return {**record, "registration": "no_extension_entrypoints"}
    if name in SOURCE_ONLY:
        source_names = {
            tool
            for file in (path / "src").rglob("*.ts")
            for tool in re.findall(
                r"name:\s*['\"](artex_[a-z_]+)['\"]", file.read_text(encoding="utf-8")
            )
        }
        record["tools"] = [
            {
                "id": f"{name}/{tool}",
                "name": tool,
                "origin": "marketplace",
                "source": entry["source"],
                "activation": "inert refusal only",
                "active_in": [],
                "registered_in": [],
                "description": {},
                "schema_sha256": {},
            }
            for tool in sorted(source_names)
        ]
        return {**record, "registration": "inert_refusal_only"}
    entrypoints = tuple(path / extension for extension in extensions)
    names, observed, failures = probe_plugin_profiles(launcher, entrypoints, baseline)
    record["tools"] = [
        {
            "id": f"{name}/{tool}",
            "name": tool,
            "origin": "marketplace",
            "source": entry["source"],
            "activation": "extension registered; integration prerequisites apply to execution",
            "active_in": [
                profile
                for profile, tools in observed.items()
                if tool in tools["active"]
            ],
            "registered_in": [
                profile
                for profile, tools in observed.items()
                if tool in tools["registered"]
            ],
            **discovery_profiles(observed, tool),
            "description": {
                profile: tools["descriptions"][tool]
                for profile, tools in observed.items()
                if tool in tools["descriptions"]
            },
            "schema_sha256": {
                profile: tools["schemas"][tool]
                for profile, tools in observed.items()
                if tool in tools["schemas"]
            },
        }
        for tool in sorted(names)
    ]
    registration = "observed"
    if failures:
        registration = "partial" if observed else "probe_failed"
    return {**record, "registration": registration, "failed_profiles": failures}


def probe_plugin_profiles(
    launcher: Path, entrypoints: tuple[Path, ...], baseline: dict[str, JSON]
) -> tuple[set[str], dict[str, JSON], list[str]]:
    """Observe progressive registration, then explicitly activate the plugin names."""
    observed = {}
    failures = []
    names: set[str] = set()
    for profile in ("eager", "progressive"):
        try:
            observed[profile] = session(
                launcher,
                extensions=entrypoints,
                config={"context": {"loadingMode": profile}},
            )
            names.update(
                set(observed[profile]["registered"])
                - set(baseline[profile]["registered"])
            )
        except (RuntimeError, subprocess.TimeoutExpired):
            failures.append(profile)
    if names:
        try:
            observed["explicit"] = session(
                launcher, extensions=entrypoints, tools=sorted(names)
            )
        except (RuntimeError, subprocess.TimeoutExpired):
            failures.append("explicit")
    return names, observed, failures


def main() -> None:
    """Write one release inventory from verified inputs."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--xcsh", type=Path, required=True)
    parser.add_argument("--marketplace", type=Path, required=True)
    parser.add_argument("--launcher", type=Path, required=True)
    parser.add_argument(
        "--release",
        default=RELEASE,
        help="Local release tag matching the verified launcher",
    )
    parser.add_argument(
        "--source",
        default="origin/main",
        help="Compare source factories against the release",
    )
    parser.add_argument(
        "--compare",
        action="append",
        default=[],
        help="Include the Console catalog of an additional source revision",
    )
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    inventory = release_inventory(
        args.xcsh,
        args.marketplace,
        args.launcher.absolute(),
        args.release,
        args.source,
        tuple(args.compare),
    )
    args.output.write_text(
        json.dumps(inventory, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )


if __name__ == "__main__":
    main()
