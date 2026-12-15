# ARM64 MDM package verification

The tag CI job runs on an unprivileged iMac runner. It stages the exact published
package, provenance and verifier scripts on the external `XCSH-CI` APFS volume.
`stage-and-verify.sh` takes an exclusive host lock, then invokes one fixed
`sudo -u robin` command. The installed `broker.py` accepts no arguments or
environment-controlled paths. It copies an allowlist of regular files without
following symlinks, checks the package, provenance and Bun digests, and starts
`qualify-clone.sh` under the VM owner's macOS security context. The verifier
runs inside a disposable clone of the clean macOS seed with guest `sudo`. The
clone is deleted, and the iMac package and account state is compared before and
after. Intel package verification retains its hosted direct-install path.
The stage changes its working directory to `/` before switching accounts:
`robin` cannot traverse the CI account's private runner workspace.

## Host installation

This is host infrastructure on the personal iMac. The seed, guest SSH key and
Apple-signed fallback tools live in `robin`'s private
`/Volumes/XCSH-CI/xcsh-mdm-5675` directory. Keep its parent owned by `robin`
and mode `0700`; keep the seed stopped between runs. Check the exact trusted
source revision and copy `broker.py` to `control/ci-broker.py` and
`qualify-clone.sh` to `control/qualify-ci-clone.sh`, both mode `0700`. Verify
their SHA-256 hashes after copying. The fixed volume UUID and private paths in
these files bind the broker to this one iMac external volume. Create
`/Volumes/XCSH-CI/xcsh-mdm-ci-inbox` owned by `xcsh-ci` with mode `0755`.
Validate `sudoers.example` with `/usr/sbin/visudo -cf`, then install it
root-owned as `/etc/sudoers.d/xcsh-mdm-ci-broker` with mode `0440` and check
`visudo -c`. The rule permits only the installed broker command as `robin`.
It does not grant the runner a shell or general administrator rights. Never
put the guest private key, runner credentials or release signing material in
Git or the CI inbox.

`mdm-package-qualification.yml` uses the pinned published v26.8.2 ARM64
package and its SHA-256 to exercise the entire route from a PR runner. The
tag job uses the automatically published release asset and its expected tag.
Both still enforce the signed Installer identity, Gatekeeper assessment,
notarization staple, provenance, system installation, clean standard-user QMD,
native load, sandbox and file integrity assertions in the guest.

The stage lock serializes jobs and the host broker has a second lock. The CI
inbox and private bundle snapshot are removed after each run. Successful
qualification logs are emitted to CI and removed from the host. Failure
evidence in `control/qualification.*` is marked for 30-day retention and is
pruned on the next broker run. Investigate a failed host-state comparison
before reusing the seed. Retain the installed broker, sudoers rule, seed and
guest key only while this iMac provides ARM64 MDM qualification; remove them
when that runner is retired or the workflow is replaced.
