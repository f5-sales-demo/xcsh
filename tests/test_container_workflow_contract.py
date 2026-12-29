from __future__ import annotations

# ruff: noqa: PT009
import json
import shutil
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

from scripts.container.check_lint_runner_routes import (
    LINKED_ISSUE_ROUTE,
    RUNNER_INPUTS,
    route_errors,
)

ROOT = Path(__file__).resolve().parent.parent
WORKFLOW = ROOT / ".github" / "workflows" / "container.yml"


def job_block(workflow: str, job: str, next_job: str | None) -> str:
    block = workflow.split(f"  {job}:\n", 1)[1]
    return block if next_job is None else block.split(f"  {next_job}:\n", 1)[0]


class ContainerWorkflowContractTests(unittest.TestCase):
    def test_marketplace_materialization_gates_both_pr_builds(self) -> None:
        workflow = WORKFLOW.read_text(encoding="utf-8")
        preflight = job_block(
            workflow, "marketplace-materialization", "container-build"
        )
        self.assertIn("runs-on: xcsh-socketless", preflight)
        self.assertIn("container-materialize.ts", preflight)
        self.assertIn("!cancelled()", preflight)
        self.assertIn("needs.toolchains.result == 'success' ||", preflight)
        for job, next_job in (
            ("container-build", "container-build-arm64"),
            ("container-build-arm64", "podman-uat-harness"),
        ):
            block = job_block(workflow, job, next_job)
            self.assertIn("!cancelled()", block)
            self.assertIn("needs.toolchains.result == 'success'", block)
            self.assertIn(
                "needs.marketplace-materialization.result == 'success'", block
            )

    def test_plugin_inventory_compares_pinned_names_and_versions(self) -> None:
        jq = shutil.which("jq")
        self.assertIsNotNone(jq)
        assert jq is not None
        plugins = [{"name": f"plugin-{n}", "version": "1.0.0"} for n in range(24)]
        entries = {p["name"] + "@test": [{"version": p["version"]}] for p in plugins}
        listed = [
            {"id": name, "entries": versions} for name, versions in entries.items()
        ]
        first_id = next(iter(entries))
        with tempfile.TemporaryDirectory() as directory:
            catalog = Path(directory) / "catalog.json"
            registry = Path(directory) / "registry.json"
            catalog.write_text(json.dumps({"name": "test", "plugins": plugins}))
            command = [
                jq,
                "-e",
                "--slurpfile",
                "catalog",
                str(catalog),
                "--slurpfile",
                "registry",
                str(registry),
                "-f",
                str(ROOT / "scripts/container/verify-plugin-inventory.jq"),
            ]
            for installed, visible, expected in (
                (entries, listed[::-1], True),
                (dict(list(entries.items())[1:]), listed, False),
                (entries, [*listed[1:], listed[1]], False),
                (
                    entries,
                    [
                        *listed[1:],
                        {"id": first_id, "entries": [{"version": "2.0.0"}]},
                    ],
                    False,
                ),
                ({**entries, first_id: [{"version": "2.0.0"}]}, listed, False),
            ):
                registry.write_text(json.dumps({"version": 2, "plugins": installed}))
                result = subprocess.run(  # noqa: S603 - resolved jq executable and fixture paths
                    command,
                    input=json.dumps({"marketplace": visible}),
                    text=True,
                    capture_output=True,
                    check=False,
                )
                self.assertEqual(result.returncode == 0, expected, result.stderr)

    def test_rustup_downloads_are_immutable_and_verified_before_execution(self) -> None:
        for name in ("Dockerfile.alpine", "Dockerfile.debian"):
            with self.subTest(dockerfile=name):
                dockerfile = (ROOT / name).read_text(encoding="utf-8")
                self.assertIn("ARG RUSTUP_VERSION", dockerfile)
                self.assertIn(
                    "COPY --from=tools /opt/toolchain-selection.json", dockerfile
                )
                self.assertIn("RUSTUP_VERSION=$(jq -er .rustup", dockerfile)
                self.assertIn(
                    "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${rust_host}/rustup-init",
                    dockerfile,
                )
                self.assertNotIn("rustup/dist/", dockerfile)
                self.assertIn(
                    '.assets.rustup["x86_64-unknown-linux-gnu"].sha256',
                    dockerfile,
                )
                self.assertIn(
                    '.assets.rustup["aarch64-unknown-linux-gnu"].sha256',
                    dockerfile,
                )
                download = dockerfile.index("--output /tmp/rustup-init")
                verify = dockerfile.index(
                    'echo "${rustup_sha256}  /tmp/rustup-init" | sha256sum -c -',
                    download,
                )
                execute = dockerfile.index("/tmp/rustup-init -y", download)  # noqa: S108 - source text only
                self.assertLess(verify, execute)
                self.assertIn("Unsupported TARGETARCH for Rust", dockerfile)
                self.assertIn("RUST_TOOLCHAIN=$(jq -er .rust", dockerfile)
                self.assertNotIn("nightly-", dockerfile)

    def test_npm_prepack_discovery_receives_authenticated_github_input(self) -> None:
        workflow = (ROOT / ".github/workflows/ci.yml").read_text()
        block = workflow.split("      - name: Publish to npm", 1)[1].split(
            "      - name:", 1
        )[0]
        self.assertIn("GH_TOKEN: ${{ github.token }}", block)

    def test_super_linter_workflow_uses_exact_runner_routes(self) -> None:
        self.assertEqual(route_errors(ROOT / ".github/workflows/super-linter.yml"), [])

    def test_super_linter_runner_routes_accept_inline_and_folded_yaml(self) -> None:
        def scalar(expression: str, indent: str, *, folded: bool) -> str:
            if not folded:
                return expression
            return ">-\n" + indent + expression.replace(" && ", "\n" + indent + "&& ")

        with tempfile.TemporaryDirectory() as directory:
            workflow = Path(directory) / "super-linter.yml"
            for folded in (False, True):
                with self.subTest(folded=folded):
                    linked_issue = scalar(LINKED_ISSUE_ROUTE, "      ", folded=folded)
                    inputs = "".join(
                        f"      {field}: {scalar(expression, '        ', folded=folded)}\n"
                        for field, expression in RUNNER_INPUTS
                    )
                    source = (
                        "jobs:\n"
                        f"  linked-issue:\n    runs-on: {linked_issue}\n"
                        f"  lint:\n    with:\n{inputs}"
                        f"  lint-xcsh:\n    with:\n{inputs}"
                    )
                    workflow.write_text(source, encoding="utf-8")
                    self.assertEqual(route_errors(workflow), [])

                    for invalid, field in (
                        (
                            source.replace("'ubuntu-latest'", "'xcsh-socketless'"),
                            "jobs.linked-issue.runs-on",
                        ),
                        (
                            source.replace(
                                "'xcsh-container-build'", "'xcsh-socketless'", 1
                            ),
                            "jobs.lint.with.container_build_runner_label",
                        ),
                        (
                            source.replace("  lint-xcsh:", "  other-job:"),
                            "jobs.lint-xcsh.with.socketless_runner_label",
                        ),
                    ):
                        workflow.write_text(invalid, encoding="utf-8")
                        errors = route_errors(workflow)
                        self.assertTrue(
                            any(
                                error.startswith(f"{field} must use ")
                                for error in errors
                            ),
                            errors,
                        )

    def test_build_time_discovery_uses_ephemeral_token_mount(self) -> None:
        workflow = WORKFLOW.read_text(encoding="utf-8")
        dockerfile = (ROOT / "Dockerfile.alpine").read_text(encoding="utf-8")
        runner = (ROOT / "scripts/tdd-docker.sh").read_text(encoding="utf-8")
        self.assertIn("--mount=type=secret,id=github_token", dockerfile)
        self.assertIn("GH_TOKEN=", dockerfile)
        self.assertIn("id=github_token,env=GH_TOKEN", runner)
        self.assertIn("GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}", workflow)
        self.assertEqual(workflow.count("github_token=${{ secrets.GITHUB_TOKEN }}"), 2)

    def test_release_toolchain_selection_is_mounted_from_file(self) -> None:
        workflow = WORKFLOW.read_text(encoding="utf-8")
        for job, next_job in (
            ("publish-ghcr-amd64", "publish-ghcr-arm64"),
            ("publish-ghcr-arm64", "publish-ghcr"),
        ):
            with self.subTest(job=job):
                block = job_block(workflow, job, next_job)
                self.assertIn(
                    "          secret-files: |\n"
                    "            toolchain_selection=${{ env.XCSH_TOOLCHAIN_SELECTION }}",
                    block,
                )
                self.assertIn(
                    "          secrets: |\n"
                    "            github_token=${{ secrets.GITHUB_TOKEN }}\n"
                    "          secret-files:",
                    block,
                )

    def test_native_builds_publish_digest_receipts_before_manifest_merge(self) -> None:
        workflow = WORKFLOW.read_text(encoding="utf-8")
        amd64 = job_block(workflow, "publish-ghcr-amd64", "publish-ghcr-arm64")
        arm64 = job_block(workflow, "publish-ghcr-arm64", "publish-ghcr")
        merge = job_block(workflow, "publish-ghcr", None)

        self.assertIn("runs-on: xcsh-container-build", amd64)
        self.assertIn("platforms: linux/amd64", amd64)
        self.assertIn("runs-on: xcsh-container-build-arm64", arm64)
        self.assertIn("platforms: linux/arm64", arm64)
        for block in (amd64, arm64):
            self.assertIn(
                "needs: [release-toolchains, trust-gate, marketplace-materialization]",
                block,
            )
            self.assertIn("uses: $/.github/actions/setup-toolchains", block)
            self.assertIn(
                "toolchain_selection=${{ env.XCSH_TOOLCHAIN_SELECTION }}", block
            )
            self.assertIn("push-by-digest=true", block)
            self.assertIn("provenance: mode=max", block)
            self.assertIn("sbom: true", block)
            self.assertEqual(block.count("docker/build-push-action@"), 1)
            self.assertIn("scripts/container/record-tested-image.sh", block)
            self.assertLess(
                block.index("record-tested-image.sh"), block.index("Upload ")
            )
            self.assertIn("digest-receipt.json", block)

        self.assertIn(
            "needs: [container-test, publish-ghcr-amd64, publish-ghcr-arm64]", merge
        )
        self.assertLess(
            merge.index("docker buildx imagetools create --dry-run"),
            merge.index('docker buildx imagetools create "${tag_args[@]}"'),
        )
        self.assertIn("!cancelled()", merge)
        for prerequisite in (
            "container-test",
            "publish-ghcr-amd64",
            "publish-ghcr-arm64",
        ):
            self.assertIn(f"needs.{prerequisite}.result == 'success'", merge)
        self.assertIn('test "$candidate" = "$expected"', merge)
        self.assertIn('test "$actual" = "$expected"', merge)
        tools = job_block(workflow, "toolchains", "release-toolchains")
        release_tools = job_block(workflow, "release-toolchains", "trust-gate")
        self.assertIn("!startsWith(github.ref, 'refs/tags/v')", tools)
        self.assertIn("if: startsWith(github.ref, 'refs/tags/v')", release_tools)
        for job, following in (
            ("container-build", "container-build-arm64"),
            ("container-build-arm64", "podman-uat-harness"),
        ):
            pr_job = job_block(workflow, job, following)
            self.assertIn(
                "needs: [toolchains, trust-gate, marketplace-materialization]", pr_job
            )
            self.assertIn("scripts/tdd-docker.sh", pr_job)
        self.assertNotIn("setup-qemu-action", workflow)
        self.assertNotIn("platforms: linux/amd64,linux/arm64", workflow)

    def test_publication_gate_requires_both_architectures_and_podman(self) -> None:
        workflow = WORKFLOW.read_text(encoding="utf-8")
        aggregate = job_block(workflow, "container-test", "publish-ghcr-amd64")
        gate = textwrap.dedent(aggregate.split("        run: |\n", 1)[1])
        bash = shutil.which("bash")
        assert bash is not None
        checks = ["AMD64_RESULT", "ARM64_RESULT", "PODMAN_HARNESS_RESULT"]
        for failed in [None, *checks]:
            with self.subTest(failed=failed):
                results = {
                    check: "failure" if check == failed else "success"
                    for check in checks
                }
                result = subprocess.run(  # noqa: S603 - the checked-in Bash gate with fixture results
                    [bash, "-e", "-c", gate], env=results, check=False
                )
                self.assertEqual(result.returncode == 0, failed is None)

    def test_release_index_rejects_missing_or_misbound_attestations(self) -> None:
        jq = shutil.which("jq")
        assert jq is not None
        command = [
            jq,
            "-ce",
            "-f",
            str(ROOT / "scripts/container/release-index-descriptors.jq"),
        ]
        manifests = []
        expected = []
        for arch, image, attestation in (("amd64", "a", "b"), ("arm64", "c", "d")):
            digest = "sha256:" + image * 64
            attestation_digest = "sha256:" + attestation * 64
            manifests.extend(
                [
                    {
                        "digest": digest,
                        "platform": {"os": "linux", "architecture": arch},
                    },
                    {
                        "digest": attestation_digest,
                        "platform": {"os": "unknown", "architecture": "unknown"},
                        "annotations": {
                            "vnd.docker.reference.type": "attestation-manifest",
                            "vnd.docker.reference.digest": digest,
                        },
                    },
                ]
            )
            expected.append(
                {
                    "architecture": arch,
                    "digest": digest,
                    "attestations": [attestation_digest],
                }
            )
        misbound = {
            **manifests[1],
            "annotations": {
                "vnd.docker.reference.type": "attestation-manifest",
                "vnd.docker.reference.digest": manifests[2]["digest"],
            },
        }
        for entries, accepted in (
            (manifests[::-1], True),
            (manifests[:-1], False),
            ([manifests[0], misbound, *manifests[2:]], False),
            ([*manifests, manifests[0]], False),
        ):
            result = subprocess.run(  # noqa: S603 - resolved jq executable with fixture JSON
                command,
                input=json.dumps({"manifests": entries}),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode == 0, accepted, result.stderr)
            if accepted:
                self.assertEqual(json.loads(result.stdout), expected)


if __name__ == "__main__":
    unittest.main()
