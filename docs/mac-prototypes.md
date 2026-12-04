# Local signed Mac prototypes

Build a manually selected xcsh worktree on an ARM64 iMac, notarize it, and install
the verified candidate on a managed MacBook before merging feature changes.
This explicitly invoked workflow does not register runners or publish releases.

Run its source-capture, failure-path, launcher and identity tests with
`bun run test:prototype`. They use task-owned fixtures and clean them after each run.

## Run a candidate

Run from the checkout containing the prototype workflow on your MacBook:

```sh
bun run prototype:mac -- --source /absolute/path/to/feature-worktree
```

The source defaults to local and the build SSH route defaults to `imac`. To
capture an Ubuntu source worktree, add the source route:

```sh
bun run prototype:mac -- \
  --source /home/robin/GIT/f5-sales-demo/xcsh/.worktrees/feature \
  --source-host r.mordasiewicz@f5.com
```

Use `--include relative/path.ts` repeatedly to select untracked source files.
Tracked working-tree edits and deletions are included automatically. Credentials,
runtime state, dependencies, binaries and Git metadata are excluded. Ignored
untracked files, symlinks and submodules are rejected. The source must remain
stable throughout capture; a detected race removes the incomplete archive.
Review the selected source before capture; file filtering cannot recognize a
credential pasted into an otherwise legitimate source file.

`--capture-only` produces a retained source archive without signing or building.
`--preflight` checks headless signing and notarization access without compiling.
The capture identity records the base commit, included source digest, dirty
status and unique build ID. An SSH source uses the same capture code as local
source; each SSH host must have the matching `cross-host-cli` skill installed.
See the skill's `scripts/install-remote` and `scripts/cross-host-doctor` commands.

## One-time iMac setup

The iMac needs Xcode command-line tools, the selected source's exact Bun version,
the Rust toolchain selected by that source, and a Developer ID Application
certificate and private key for team `97ZYL78T5F`. Its private key must permit
headless `codesign` access. A successful identity listing alone does not prove
that access; preflight signs a disposable probe and verifies its signature.
Use the existing Homebrew installation to manage tool versions. The workflow
reports a source/toolchain version mismatch and never substitutes another version.

The orchestrator and SSH workers require Python 3.13 or newer. They use only the
standard library. Compilation, signing and notarization run on the iMac. The
MacBook uses Apple verification tools and the compiled candidate for acceptance.

Corpus generation reads GitHub release metadata using the iMac's existing `gh`
login. An explicit `GITHUB_TOKEN` or `GH_TOKEN` in the worker environment takes
precedence. The credential stays in the build process environment and is excluded
from the source archive, command evidence and candidate receipt.

Create `/Users/robin/.config/xcsh/prototype.json`, owned by `robin` with mode 0600:

```json
{
  "signing_identity": "Developer ID Application: Robin Mordasiewicz (97ZYL78T5F)",
  "keychain": "/Users/robin/Library/Keychains/login.keychain-db",
  "keychain_password_file": "/Users/robin/.config/xcsh/prototype-keychain-password.txt",
  "notary_profile": "xcsh-prototype",
  "vertex_file": "/Users/robin/.config/xcsh/vertex-build.json",
  "bun": "/opt/homebrew/bin/bun"
}
```

The optional keychain password file must be an owner-only regular file. Its
contents are used through the macOS Security API, never placed in process
arguments or logs. Unlock is repeated before signing and notarization so normal
keychain locking policies can stay in effect. A dedicated signing keychain can
also be selected. Default keychain, search list and lock settings are preserved.
Keep a local owner/purpose/release-condition manifest alongside persistent
credential files; remove them when prototype automation is retired or rotate
them when the corresponding credential changes.

The licensed Vertex file must also be owner-only JSON with nonempty `clientId`
and `clientSecret` fields. Its values remain on the iMac and are passed to the
existing licensed compiler. They never enter the source archive or public receipt.

Store and validate the notarization credential once:

```sh
ssh -t imac 'xcrun notarytool store-credentials xcsh-prototype \
  --apple-id YOUR_APPLE_ID --team-id 97ZYL78T5F \
  --keychain /Users/robin/Library/Keychains/login.keychain-db'
```

Enter the Apple **app-specific** password at the secure prompt. An ordinary
Apple account password is insufficient. A notarization API key can instead be
stored with `notarytool store-credentials --key PATH --key-id ID --issuer ISSUER`.
GitHub secret values cannot be read back through GitHub APIs. This local workflow
requires a local validated profile and does not transfer credentials through CI.

Run `bun run prototype:mac -- --preflight` to verify the configured keychain and
profile. Neither code compilation nor source capture starts until preflight passes.

## Build identity and verification

The iMac creates a private task-owned Git worktree from the filtered source.
It reuses the release native build, standalone entry point, Markit bundle plugin,
API/catalog generation, documentation indices, stats/Office resources, plist
layout and hardened-runtime entitlements. Older compatible feature branches
receive a narrow identity/update adapter; unknown compiler or update entry points
are rejected. The adapter hash is recorded separately from the original source
digest. Original source archives are never overwritten by build instrumentation.

Both the xcsh and vendor Markit ARM64 native inputs are signed and notarized
before embedding. The compiled executable, app and DMG are signed; accepted
notarization and valid app/DMG staples are required. The distinct app is
`xcsh Prototype.app`, with bundle identifier `com.f5.xcsh.prototype`. Prototype
identity does not advance the release version. Its native extraction version
includes the build ID to avoid replacing a release or another candidate's addon.

On the MacBook, the workflow verifies the transferred DMG hash, every sealed app
file, signing team, runtime entitlements, notarization assessment and staples.
It copies the app to `~/Applications/xcsh-prototypes/<build-id>/`, then exercises
the embedded xcsh native addon, API specs, documentation/QMD, Office resources,
native conversion helper and executable update protection in disposable state.
The installed executable reports its embedded identity with `--prototype-identity`.

## Launch and acceptance

The launcher defaults to `~/.local/bin/xcsh-prototype`:

```sh
~/.local/bin/xcsh-prototype --help
~/.local/bin/xcsh-prototype
```

It preserves the terminal's directory, literal arguments and your normal xcsh
configuration and sessions. Prototype execution can modify that normal profile.
Candidate identity is printed on launch, and executable self-update is blocked
in the shared update path even when the app executable is launched directly.

Select another verified candidate with `--select BUILD_ID`. For a single launch,
set `XCSH_PROTOTYPE_BUILD_ID=BUILD_ID`. This selects an installed candidate; it
does not manufacture the compile-time identity or bypass installation checks.

Artifact readiness, automated managed-MacBook smoke checks and intended feature
acceptance are separate receipt fields. After observing the intended feature
with the normal profile, record the owner assertion:

```sh
bun run prototype:mac -- --accept-feature BUILD_ID \
  --note 'Describe the feature exercised and the observed result'
```

Acceptance binds to that exact source digest. A new source change needs a new
candidate and fresh checks. Automated smoke success establishes the behaviors
exercised by those checks; it does not establish arbitrary feature acceptance.

## Cleanup and recovery

Every ordinary success, failure and interruption removes remote build worktrees,
native/build outputs, signing probes, packaging files and local transfer scratch.
An abrupt process kill or unreachable SSH can leave scratch behind. Check the
owner manifest and all worker/build subprocesses before removing that exact path.
Never remove a live `.workflow.lock` or iMac `build.lock`; inspect their PID and
task reference first. `cleanup-pending.json` records any unfinished remote cleanup.

The store retains the current and previous verified candidates. Superseded clean
candidates are pruned only when no process references their app. A dirty candidate
retains its single canonical compressed source until committed or explicitly
abandoned. Captures and minimum original failure evidence have a retention manifest
and can be released after review. A failed candidate is never selected automatically.

```sh
bun run prototype:mac -- --release BUILD_ID
bun run prototype:mac -- --release BUILD_ID --abandon-source
```

The second command explicitly abandons a retained dirty snapshot. Release rejects
selected, rollback or running candidates and paths outside the owned store.
Only retire a dirty snapshot after its source is committed elsewhere or its work
is intentionally abandoned. Credential files on the iMac are persistent setup
inputs; they are not disposable per-build scratch.
