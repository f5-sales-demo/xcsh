# macOS MDM package verification

The tag CI job runs on an unprivileged iMac runner. It stages the exact published
package, provenance and verifier scripts on the external `XCSH-CI` APFS volume.
`stage-and-verify.sh` takes an exclusive host lock, then connects to localhost
with a dedicated SSH key restricted to one forced broker command in `robin`'s
login session. The installed `broker.py` accepts no arguments or
environment-controlled paths. It copies an allowlist of regular files without
following symlinks, checks the package, provenance and Bun digests, and starts
`qualify-clone.sh` under the VM owner's macOS security context. The verifier
runs inside a disposable clone of the clean macOS seed with guest `sudo`. The
clone is deleted, and the iMac package and account state is compared before and
after. The Intel check installs Apple Rosetta inside the disposable guest and verifies translated execution before the package install.

## Host installation

This is host infrastructure on the personal iMac. The seed, guest SSH key and
Apple-signed fallback tools live in `robin`'s private
`/Volumes/XCSH-CI/xcsh-mdm-5675` directory. Keep it owned by `robin`
and mode `0700`; keep the seed stopped between runs. Check the exact trusted
source revision and copy `broker.py` to `control/ci-broker.py` and
`qualify-clone.sh` to `control/qualify-ci-clone.sh`, both mode `0700`. Verify
their SHA-256 hashes after copying. The fixed volume UUID and private paths in
these files bind the broker to this one iMac external volume. Create
`/Volumes/XCSH-CI/xcsh-mdm-ci-inbox` owned by `xcsh-ci` with mode `0755`.
Generate a dedicated Ed25519 key for `xcsh-ci` in its private `.ssh` directory,
and pin the local SSH server's Ed25519 public key in a private known-hosts file
under the alias `xcsh-mdm-local`. Add that CI key's public half to `robin`'s
`authorized_keys` with `from="127.0.0.1"`, `restrict`, and the fixed forced
command `/usr/bin/python3 -I /Volumes/XCSH-CI/xcsh-mdm-5675/control/ci-broker.py`.
Keep `authorized_keys` and the CI private key mode `0600`. Verify the forced
command from `xcsh-ci` using pinned host-key checking. An arbitrary requested
SSH command must still invoke the broker. The CI account receives no general
shell or administrator access as `robin`. Never put the guest private key, the
broker private key, runner credentials or release signing material in Git or
the CI inbox.

`mdm-package-qualification.yml` uses the pinned published v26.8.2 Intel and ARM64 packages and their SHA-256 digests to exercise the entire route from a PR runner. The
tag job uses the automatically published release asset and its expected tag.
Both still enforce the signed Installer identity, Gatekeeper assessment,
notarization staple, provenance, system installation, clean standard-user QMD,
native load, sandbox and file integrity assertions in the guest.

The stage lock serializes jobs and the host broker has a second lock. The CI
inbox and private bundle snapshot are removed after each run. Successful
qualification logs are emitted to CI and removed from the host. Failure
evidence in `control/qualification.*` is marked for 30-day retention and is
pruned on the next broker run. Investigate a failed host-state comparison
before reusing the seed. Retain the installed broker, forced-command key, seed
and guest key only while this iMac provides macOS MDM qualification; remove
them when that runner is retired or the workflow is replaced.
