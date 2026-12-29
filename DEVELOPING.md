# Developing xcsh

Repository-specific engineering guide for all contributors — human developers and AI coding agents: prerequisites, project structure, setup, the TDD workflow, linting, testing, release automation, and architecture.

For the fleet-wide contribution process — issues, branches, pull requests, review, and engineering standards — see [CONTRIBUTING.md](CONTRIBUTING.md).

Fork: `@f5-sales-demo/xcsh` | Upstream: `can1357/oh-my-pi`

---

## Table of contents

1. [Prerequisites](#prerequisites)
2. [Project structure](#project-structure)
3. [Setup](#setup)
4. [Development workflow](#development-workflow)
5. [Linting and formatting](#linting-and-formatting)
6. [Testing](#testing)
7. [Office add-in](#office-add-in)
8. [Commit conventions](#commit-conventions)
9. [Pull requests](#pull-requests)
10. [Architecture overview](#architecture-overview)
11. [Evidence standards](#evidence-standards)

---

## Prerequisites

On an F5-managed MacBook, edit source and use Git locally. Run dependency
bootstrap, xcsh source commands, macOS native builds and tests over SSH on the
personal ARM64 iMac (`ssh imac`). Run Linux native work on Ubuntu. Prepare
[signed Mac prototypes](docs/mac-prototypes.md) on the iMac for managed MacBook
testing.

For the managed MacBook account, create the source development marker once.

```sh
mkdir -p ~/.config/xcsh
touch ~/.config/xcsh/managed-mac-development
```

The marker stops development commands before dependency repair or native
compilation and loading. The signed prototype workflow still runs locally.
Run LiteLLM checks on the managed MacBook and public AI or subscription checks
on the personal iMac, Ubuntu or NUC.

| Tool | Minimum version | Verify |
| --- | --- | --- |
| `bun` | The stable version in `package.json` (`packageManager`) | `bun --version` |
| `git` | 2.x | `git --version` |
| `gh` | 2.x | `gh auth status` |
| `cargo` | selected stable | `cargo --version` |

> **Package manager: bun only.** This monorepo uses Bun workspaces. Never use `npm`, `yarn`, or `pnpm` — they cannot resolve `workspace:` protocol references and produce broken `node_modules` in worktrees. Do not substitute a plain `bun install` for the worktree bootstrap below.

Dependency and toolchain refreshes select the latest stable releases immediately.
This prerelease project has no release-age eligibility window. Both root and
package-local Bun installation configurations disable the minimum release age.
Record exact versions, lockfiles and artifact hashes for each qualified build;
refresh those selections as development continues and re-run the relevant checks.

---

## Managed Codex instructions and agent policy

When developing features or refactoring codebase components using AI coding assistants (Codex, Claude Code, Antigravity):

- **Governance alignment**: Follow rules defined in `AGENTS.md` and repository `.claude/governance.json`.
- **Managed prompt isolation**: Do not build system prompts in code. Prompts live in static `.md` files under `packages/coding-agent/src/prompts/` and render using Handlebars (`prompt.render`).
- **Engineering verification**: All non-trivial PRs require systematic planning, strict TDD verification, and completion auditing.

---

## Project structure

### Monorepo layout

```text
xcsh/
├── packages/
│   ├── coding-agent/    # Main CLI agent (TypeScript)
│   ├── office-pane/     # Office task pane, Office.js host tools, and acceptance harnesses
│   ├── ai/              # AI provider abstractions
│   ├── tui/             # Terminal UI primitives
│   ├── agent/           # Core agent runtime
│   ├── utils/           # Shared utilities
│   ├── natives/         # Native Bun bindings (Rust via napi)
│   └── stats/           # Usage statistics
├── crates/              # Rust crates (brush-*, pi-natives, tree-sitter-glimmer)
├── biome.json           # Biome v2 linter/formatter config
├── tsconfig.json        # Root TypeScript config
└── Cargo.toml           # Rust workspace root
```

### Source tree (`packages/coding-agent/src/`)

```text
src/
├── cli.ts, main.ts, index.ts, sdk.ts
├── cli/                 # CLI argument and command adapters
├── commands/            # Command handlers (launch, shell, ssh, ...)
├── modes/               # Interactive, print, RPC runtimes + UI controllers
├── session/             # AgentSession, persistence, storage, compaction
├── tools/               # Built-in tool implementations
├── task/                # Subagent orchestration and parallel execution
├── capability/          # Capability definitions and schemas
├── discovery/           # Provider discovery (native/editor/etc.)
├── extensibility/       # Extensions, hooks, custom tools, plugins, skills
├── lsp/                 # Language server client integration
├── internal-urls/       # Protocol router (agent://, docs://, rule://, ...)
├── exec/ ipy/ ssh/      # Execution backends (shell, python, ssh)
├── web/                 # Search providers + domain scrapers
├── patch/               # Edit/patch parser + diff utilities
└── config/ utils/ tui/  # Settings, helpers, low-level TUI primitives
```

---

## Setup

Select the execution host before bootstrapping a worktree. On the managed
MacBook, use `ssh imac` for the bootstrap and source commands below. You can
keep the edited worktree on the MacBook and pass its exact path to the signed
prototype workflow.

### 1. Create a GitHub issue

Every change starts with a GitHub issue. Map work type to commit prefix:

| Work type | Prefix | Label |
| --- | --- | --- |
| New feature | `feat` | `enhancement` |
| Bug fix | `fix` | `bug` |
| Maintenance | `chore` | `chore` |
| Refactor | `refactor` | `refactor` |
| Documentation | `docs` | `documentation` |

```bash
gh issue create --title "<TYPE>: <IMPERATIVE_DESCRIPTION>" --label "<LABEL>"
```

### 2. Create a development worktree

Never commit directly to `main`. All development takes place in isolated worktrees under `.worktrees/`.

Every fresh worktree starts without `node_modules`: Git worktrees do not inherit workspace
dependencies from the primary checkout or another worktree. A new worktree is intentionally not
ready for development evidence until its dependency bootstrap succeeds. Run the bootstrap before
source assessment, a TDD red run, any focused or full test, `bun run dev`, a build, or a baseline.

**Branch naming**: `<TYPE>/issue-<N>-<SHORT_DESCRIPTION>` (lowercase, hyphen-separated, 3–5 words).

```bash
# Set your branch (from the issue created in step 1)
BRANCH="<TYPE>/issue-<N>-<SHORT_DESCRIPTION>"

# Create worktree from latest origin/main
git fetch origin
git worktree add --no-track ".worktrees/${BRANCH}" -b "${BRANCH}" origin/main
cd ".worktrees/${BRANCH}"

# Bootstrap this worktree before assessing or running the source.
# Use the stable Bun version declared by this checkout.
bash scripts/ci-bun-install.sh

# Reuse the bootstrap selection throughout this development run.
export XCSH_TOOLCHAIN_SELECTION="$PWD/node_modules/.cache/xcsh-toolchain-selection.json"
python3 scripts/resolve_toolchains.py --output "$XCSH_TOOLCHAIN_SELECTION"
export BUN_VERSION="$(python3 scripts/resolve_toolchains.py --output "$XCSH_TOOLCHAIN_SELECTION" --field bun)"
export RUSTUP_TOOLCHAIN="$(python3 scripts/resolve_toolchains.py --output "$XCSH_TOOLCHAIN_SELECTION" --field rust)"
rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --component rustfmt --component clippy --component rust-analyzer

# Verify/build the source-matched native addon before a direct CLI invocation
# (bun run dev, test:ts, and coding-agent tests already run this automatically)
bun scripts/ensure-dev-native.ts

# Capture test baseline
bun run test 2>&1 | tee .worktree-test-baseline.txt
```

The bootstrap also prepares both genuine documentation SQLite assets before source imports.
It checks their compressed and decompressed identities, reuses verified shared cache references,
and runs the existing pinned corpus generators when assets are missing. A corrupt existing asset
blocks startup and remains available for diagnosis. Source development and compiled releases use
the same corpus identity checks.

Run `python3 scripts/resolve_toolchains.py --project-bun-version` from the worktree to see its required Bun version.
The bootstrap, CI, container builds, and signed prototypes use the exact stable Bun release in
`package.json`. When upgrading Bun, qualify the new stable release with a clean bootstrap and
verify both documentation corpora and generated artifacts before merging. The bootstrap installs
from the frozen lockfile,
creates the Bun workspace links, runs required package lifecycle setup, and rejects changes to the
tracked tree. A successful exit is the prerequisite for trustworthy development or test evidence.

Module-resolution errors before a successful bootstrap are invalid environment evidence, not test
failures or code findings. In particular, a missing internal package such as
`@f5-sales-demo/pi-utils` can mean the fresh worktree was never initialized; it does not prove that
someone used npm. Run `bash scripts/ci-bun-install.sh` and reproduce the error after it succeeds
before investigating source behavior.

---

### Native development readiness

Use the normal development/test entry points; do not hand-edit the generated native JavaScript
stub to add missing exports such as `PowerAssertion`. The readiness bootstrap compares native
sources, generated bindings, the host artifact and build settings, then probes every declared
runtime export in a fresh Bun process. Missing, incompatible or changed artifacts trigger a
build and a second probe. A matching readiness receipt avoids another build.

Concurrent preparation in one worktree is serialized through
`node_modules/.cache/xcsh-native-ready.json.lock`. A waiting process checks readiness again after
the owner finishes. Normal success and failure release the lock. An abruptly terminated owner
can leave an abandoned lock: the waiter reports its PID/start time and times out after ten
minutes. Verify that **both the preparation process and its build subprocesses have ended**
before removing that exact lock; never delete a live owner's lock or assume age proves it is stale.
Do not remove the native artifact or change generated bindings to bypass a lock or probe failure.

If preparation fails, fix the reported Rust/build prerequisite and rerun the same entry point.
If sources changed during preparation, rerun it to build the current sources. Cross-compilation
targets are rejected for development tests; these need the host platform/architecture addon.

## Development workflow

### TDD: red-green-refactor

All feature development and bug fixes follow strict test-driven development:

1. **Red**: Write a failing test in `packages/<PACKAGE>/test/<FEATURE>.test.ts`.
2. **Confirm failure**: Run `bun test --cwd packages/<PACKAGE> --filter <TEST_NAME> --max-concurrency 2`.
3. **Green**: Write the minimal implementation to pass the test.
4. **Confirm success**: Re-run the targeted test.
5. **Full package check**: Run package-level tests and type checks (`bun run check:ts`).
6. **Refactor**: Clean up code and verify tests remain green.

---

## Linting and formatting

### Biome configuration (`biome.json`)

The codebase uses Biome v2 for formatting and linting:

- Indentation: Tabs (width: 3).
- Line width: 120 columns.
- Quotes: Double quotes.
- Semicolons: Always.
- Trailing commas: All.

### Commands

| Command | Action |
| --- | --- |
| `bun run dev` | Start the source development CLI |
| `bun run build` | Build all workspaces that provide a build script |
| `bun run check` | Biome check + `tsc` type-check (read-only) |
| `bun run lint` | Biome lint only (read-only) |
| `bun run fmt` | Biome format (modifies files) |
| `bun run fix` | Biome auto-fix (modifies files) |
| `bun run check:ts` | TypeScript lint and type-check |
| `bun run check:rs` | Rust cargo check and clippy verification |

---

## Testing

### Running tests

Bun provides the test runner for the TypeScript workspace suite:

```bash
# Full test suite (bounded concurrency)
bun run test

# Scoped package tests
bun test --cwd packages/coding-agent --filter "<PATTERN>" --max-concurrency 2

# Targeted single file test
bun test test/xcsh-profile-service.test.ts --max-concurrency 2
```

### Quota terminal acceptance on Ubuntu

Run the quota interaction audit from a bootstrapped xcsh worktree on Ubuntu.

```sh
python3 -B -m scripts.installed_agent_acceptance.quota_herdr
```

The driver starts isolated named Herdr sessions and launches `bun run dev`
with a loopback tenant and model fixture. It checks keyboard navigation, tables,
export review, compound turns, request order, and the session journal. Use
`--size 68x22` to repeat one terminal size or `--output PATH` to retain the
synthetic viewport captures and results. The driver removes its temporary
profiles, fixtures, and Herdr sessions after each run.

---

## Office add-in

Refer to the [Office add-in development guide](packages/office-pane/DEVELOPING.md) for Office-specific architecture, Office.js mock bindings, test matrices, and sideloading instructions. Acceptance inventories are documented in the [Office pane UAT checklist](packages/office-pane/UAT.md).

---

## Commit conventions

The local pre-commit hook requires ShellCheck and shfmt 3.15.0 for staged shell sources.
For staged Python, it uses uv to run the governed Super-Linter versions of Ruff lint,
Ruff format, and mypy with the repository's configuration.
Run `python3 scripts/check_shell.py` for a full tracked-shell audit before pushing.
Repair existing findings locally; missing linters and failed checks block commits.


This repository strictly enforces [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<scope>): <imperative summary>

<body explaining why this change was made>

Closes #<N>
```

---

## Pull requests

Once all tests pass and linting is clean:

```bash
git push -u origin "$(git branch --show-current)"
gh pr create --title "<TYPE>(<SCOPE>): <DESCRIPTION>" --body "Closes #<N>"
```

### Submit the reviewed head from Ubuntu

Wait for the required PR checks. From an xcsh checkout with the preflight command,
fetch the exact head and current `main`. Use the SHA you reviewed and tested for
`head`.

```bash
repo=f5-sales-demo/xcsh
pr=123
head=$(gh pr view "$pr" -R "$repo" --json headRefOid --jq .headRefOid)
base=$(gh api "repos/$repo/branches/main" --jq .commit.sha)
git fetch --no-tags origin refs/heads/main "refs/pull/$pr/head"
bun scripts/merge-preflight.ts --head "$head" --base "$base"
bash scripts/submit-merge-preflight.sh "$pr" "$base" "$head"
```

The check combines both committed trees in a disposable detached worktree and
reports merge conflicts or stale source-boundary audit rows. Run it for all
PRs, including test-only changes. If the audit is stale, incorporate the
reported base into the PR branch and run
`bun packages/coding-agent/scripts/audit-tui-source-boundaries.ts`. Commit
the refreshed audit and repeat the check on the new head. If either live SHA
changes before submission, repeat with the new pair and verify any new head.

When the general Auto-Merge workflow is enabled, trusted same-repository PRs
also run preflight after Super-Linter succeeds. Use the Ubuntu procedure for
manual submission. API-spec and Console catalog workflows submit their generated
PRs directly through preflight. Generated release branches are
submitted by the release producer once their required checks pass and the queue
is empty. See the [queue runbook](https://github.com/f5-sales-demo/docs-control/blob/main/docs/xcsh-merge-queue.md)
for recovery.

---

## Architecture overview

### Saved XC connections

Use [context-operations.ts](packages/coding-agent/src/services/context-operations.ts) for saved connection
operations shared by `/context` and `xcsh context`. Put credential verification, bundle handling, and environment
changes there so both entry points apply the same rules. `ContextService` owns record validation and persistence.
Command adapters own input syntax, reviews, and presentation. Tenant and namespace changes use the session APIs.

### Boot sequence

```text
process argv ──► cli.ts (runCli) ──► commands/* ──► main.ts (runRootCommand) ──► createAgentSession(...)
                                                                                          │
                                                                   ┌──────────────────────┼──────────────────────┐
                                                                   ▼                      ▼                      ▼
                                                           InteractiveMode            PrintMode               RpcMode
```

---

## Evidence standards

All claims about bug fixes, test results, and lint status must be verified with terminal command outputs before opening or merging pull requests.

### Biome JSON coverage

Changed JSON enters Biome through the allowlist in `biome.json`. The generated
TUI readability evidence uses the generator's two-space, expanded JSON format.
The TUI readability ledger and implementation ledger, locale catalogs, package metadata, release corpus snapshots, and legacy fidelity and source-boundary
audit data remain outside that allowlist. The generated native TypeScript
declaration is explicitly excluded.
