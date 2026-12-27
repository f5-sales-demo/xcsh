# Local signed Mac prototypes

Use a signed xcsh prototype to reproduce an issue or test a fix while CI runs.
Capture the selected worktree and build, sign, and notarize it on an ARM64 iMac.
Verify the exact candidate before any runtime checks. Use the managed MacBook
for device-specific checks and the personal iMac for portable checks when
device enforcement stops a launch.
You can start these checks before the change merges or CI publishes a build.

Run its source-capture, failure-path, launcher and identity tests with
`bun run test:prototype`. They use task-owned fixtures and clean them after each run.

## Package a candidate

Run from the checkout containing the prototype workflow on your MacBook:

```sh
bun run prototype:mac -- --preflight
bun run prototype:mac -- --source /absolute/path/to/feature-worktree
```

The source defaults to local and the build SSH route defaults to `imac`. To
capture an Ubuntu source worktree, add the source route:

```sh
bun run prototype:mac -- \
  --source /srv/xcsh/.worktrees/feature \
  --source-host developer@source.example.com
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
Packaging checks the selected source's Bun pin against the configured iMac
executable before installing dependencies. If the versions differ, update the
`bun` field in the iMac's private prototype configuration to the absolute path
of a verified executable at the required version.
Packaging verifies the transferred DMG hash, signature, and notarization staple.
It reports the build ID, Developer ID publisher, and DMG location. Use that
build ID for verification, installation, and runtime checks.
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
MacBook can verify the sealed candidate with Apple tools without launching it.

Corpus generation reads GitHub release metadata using the iMac's existing `gh`
login. An explicit `GITHUB_TOKEN` or `GH_TOKEN` in the worker environment takes
precedence. The credential stays in the build process environment and is excluded
from the source archive, command evidence and candidate receipt.

Create `~/.config/xcsh/prototype.json`, owned by the build account with mode 0600:

```json
{
  "signing_identity": "Developer ID Application: Example Developer (97ZYL78T5F)",
  "keychain": "~/Library/Keychains/login.keychain-db",
  "keychain_password_file": "~/.config/xcsh/prototype-keychain-password.txt",
  "notary_profile": "xcsh-prototype",
  "vertex_file": "~/.config/xcsh/vertex-build.json",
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
  --keychain ~/Library/Keychains/login.keychain-db'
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

## Build from multiple sessions

The iMac accepts up to four concurrent native ARM64 prototype builds. A fifth
request exits with a capacity message. Retry it after another build finishes.
Each build owns its worktree, scratch, outputs, and receipts. The iMac's
GitHub Actions runners can run jobs alongside the prototype workers.

Give each concurrent session a separate store and launcher directory. Use the
same store and launcher directory for that session's verify, install, and
release commands. For example, use a distinct name for each session:

```sh
prototype_session_dir="$HOME/Applications/xcsh-prototypes-my-feature"
bun run prototype:mac -- --source /absolute/path/to/worktree \
  --store "$prototype_session_dir/store" --bin-dir "$prototype_session_dir/bin" \
  --ssh-helper "$HOME/.local/bin/xcsh-imac-prototype-ssh"
```

## Verify the exact candidate

```sh
bun run prototype:mac -- --verify BUILD_ID
```

Verification checks the DMG checksum, Developer ID signature, notarization
staple, and Gatekeeper assessment. It mounts the DMG read-only, verifies the
app's sealed files, signature, entitlements, staple, and Gatekeeper assessment,
then detaches it without installing or executing the candidate. A successful
assessment verifies the artifact. Device enforcement still applies at runtime.

## Install and smoke-test the verified candidate

Run this command on the personal iMac, or on the managed MacBook when you need
to test there and normal device enforcement permits the verified candidate.
Installation includes execution. The workflow prints the build ID, Developer ID
publisher, and stage before Gatekeeper assessment and runtime smoke. The
launcher prints the same information before executing the candidate. If a GRC
prompt appears, cancel it without submitting a request. Interrupt the running
command with Ctrl-C and record the build ID, publisher, and stage. A stopped
smoke sequence leaves the candidate unaccepted. Preserve MDM, Gatekeeper,
quarantine, and signing enforcement.

To test the same candidate on the iMac, transfer its `candidate.dmg`,
`receipt.json`, and `retention.json` together under the same build ID in the
iMac prototype store. Run `--verify BUILD_ID` there before installing it.

```sh
bun run prototype:mac -- --install BUILD_ID
```

The workflow uses the artifact identity, checksum, publisher, and verification
gates in the candidate receipt. Receipts from earlier versions remain usable.

Installation verifies every sealed app file, signing team, runtime entitlements,
notarization assessment and staples. It copies the app to
`~/Applications/xcsh-prototypes/<build-id>/`, then exercises
the embedded xcsh native addon, API specs, documentation/QMD, Office resources,
native conversion helper and executable update protection in disposable state.
The installed executable reports its embedded identity with `--prototype-identity`.

## Launch and acceptance

Installation prints the selected build ID, store and absolute launcher path.
Use the path printed by that installation. The default store uses
`~/.local/bin/xcsh-prototype`. An isolated installation uses its own
`--bin-dir`.

```sh
"/absolute/path/to/xcsh-prototype" --prototype-identity
"/absolute/path/to/xcsh-prototype" --help
```

It preserves the terminal's directory, literal arguments and your normal xcsh
configuration and sessions. Prototype execution can modify that normal profile.
Candidate identity is printed on launch, and executable self-update is blocked
in the shared update path even when the app executable is launched directly.

Use `--select BUILD_ID` to switch to a previously installed candidate that
passed smoke checks. For a single invocation, use
`XCSH_PROTOTYPE_BUILD_ID=BUILD_ID xcsh-prototype` with an active selection.
Installing or selecting a candidate refreshes the launcher for its store.

For isolated testing, pass a task-owned `--store` and `--bin-dir` to the workflow
and invoke that store's launcher by explicit path. Keep ordinary `xcsh` on its
installed channel.

Record the build ID, artifact verification result, launch outcome, and host.
Follow the local host guide for AI provider routing. Record a provider request
as its own acceptance result. After observing the intended feature with the
normal profile, record the owner assertion:

```sh
bun run prototype:mac -- --accept-feature BUILD_ID \
  --note 'Describe the feature exercised and the observed result'
```

Acceptance binds to that exact source digest. A new source change needs a new
candidate and fresh checks. Automated smoke success establishes the behaviors
exercised by those checks; it does not establish arbitrary feature acceptance.

## Return to the official Homebrew build

After the official release containing the fix ships, use the existing
Homebrew installation:

```sh
/opt/homebrew/bin/brew install --cask f5-sales-demo/tap/xcsh
# For an existing installation:
/opt/homebrew/bin/brew upgrade --cask f5-sales-demo/tap/xcsh
command -v xcsh
/opt/homebrew/bin/brew list --cask --versions xcsh
xcsh --version
```

Confirm that `xcsh` resolves to the Homebrew installation and that the installed
version contains the change. Exercise the delivered behavior and record the
release result separately from prototype acceptance. Once the task's candidates
are idle, deactivate the selection on the host running the prototype:

```sh
bun run prototype:mac -- --deactivate
bun run prototype:mac -- --release BUILD_ID
```

Deactivation refuses to clear a selection while its current or rollback
candidate is running. It clears the selection and removes the launcher generated
for that store. Release each finished candidate with its build ID.

### Verify the model picker in a Homebrew release

On the managed ARM64 MacBook, use the exact published tag and a profile with
qualified Anthropic and OpenAI LiteLLM routes. The check uses the active agent
directory by default. Use `--agent-dir` to set the profile explicitly.

```sh
python3 -m scripts.installed_agent_acceptance.model_picker_homebrew --tag "$TAG"
```

The check installs or upgrades the official cask when needed. It verifies the
installed app and its release provenance, opens `/model` and checks the assignments for both LiteLLM families before
applying each with one Enter. It verifies the saved selection after a restart and sends
a synthetic Anthropic Messages request. It returns a nonzero exit code if any phase fails
and removes its temporary profile and terminal captures on exit.

## Cleanup and recovery

Every ordinary success, failure and interruption removes remote build worktrees,
native/build outputs, signing probes, packaging files and local transfer scratch.
An abrupt process kill or unreachable SSH can leave scratch behind. Check the
owner manifest and all worker/build subprocesses before removing that exact path.
Keep live `.workflow.lock` and iMac `build.lock` directories in place. For the iMac,
`build.lock/slot-*.json` records each worker's PID and task. Older controllers
use `build.lock/owner.json` and require exclusive access to the builder. A slot
from an interrupted build can be reused when its worker and command process
group have exited. `cleanup-pending.json` records unfinished remote cleanup.

The store retains the current and previous verified candidates. Superseded clean
candidates that passed smoke checks are pruned only when no process references
their app. Pending candidates remain until installed or explicitly released after
the acceptance decision. A dirty candidate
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
