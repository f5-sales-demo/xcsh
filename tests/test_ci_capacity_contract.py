#!/usr/bin/env python3
# ruff: noqa: PT009
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKFLOWS = ROOT / ".github/workflows"


class CiCapacityContractTests(unittest.TestCase):
    def test_ci_builds_linux_natives_once_and_aggregates_test_shards(self) -> None:
        workflow = (WORKFLOWS / "ci.yml").read_text(encoding="utf-8")
        self.assertIn("  native-linux-x64-baseline:\n", workflow)
        self.assertIn("  native-linux-x64-modern:\n", workflow)
        self.assertIn("  assemble-native-linux-x64:\n", workflow)
        self.assertIn("TARGET_VARIANTS: baseline", workflow)
        self.assertIn("TARGET_VARIANTS: modern", workflow)
        self.assertIn("native-manifest.json", workflow)
        self.assertIn(
            'ci-native-manifest.ts create --source-sha "$GITHUB_SHA"', workflow
        )
        self.assertIn("  test-rust:\n", workflow)
        self.assertIn("  test-typescript-independent:\n", workflow)
        self.assertIn("  test-typescript-native:\n", workflow)
        independent = workflow.split("  test-typescript-independent:\n", 1)[1].split(
            "  test-typescript-native:\n", 1
        )[0]
        native = workflow.split("  test-typescript-native:\n", 1)[1].split(
            "  test:\n", 1
        )[0]
        self.assertNotIn("    needs:", independent)
        self.assertIn("bun run test:ts -- --shard=native-independent", independent)
        self.assertIn("    needs: assemble-native-linux-x64\n", native)
        self.assertIn("bun run test:ts -- --shard=native-dependent", native)
        self.assertIn(
            "    needs: [test-typescript-independent, test-typescript-native, test-rust]\n",
            workflow,
        )
        self.assertIn("bun scripts/ci-native-manifest.ts verify", workflow)
        self.assertIn(
            "XCSH_NATIVE_MANIFEST_TOOL: ${{ github.workspace }}/scripts/ci-native-manifest.ts",
            native,
        )
        self.assertIn('XCSH_TEST_FILE_WORKERS: "0"', workflow)
        for platform in (
            '"platform":"linux","arch":"arm64"',
            '"platform":"win32"',
            '"platform":"darwin"',
        ):
            self.assertIn(platform, workflow)

    def test_self_hosted_linux_setup_is_verification_only(self) -> None:
        ci = (WORKFLOWS / "ci.yml").read_text(encoding="utf-8")
        setup_bun = (ROOT / ".github/actions/setup-bun/action.yml").read_text(
            encoding="utf-8"
        )
        setup_rust = (ROOT / ".github/actions/setup-rust/action.yml").read_text(
            encoding="utf-8"
        )
        setup_zig = (ROOT / ".github/actions/setup-zig/action.yml").read_text(
            encoding="utf-8"
        )
        verifier = (ROOT / "scripts/verify-self-hosted-tools.sh").read_text(
            encoding="utf-8"
        )
        self.assertIn("uses: $/.github/actions/setup-bun", ci)
        self.assertNotIn("taiki-e/install-action@", ci)
        self.assertNotIn("sudo apt-get install --yes --no-install-recommends llvm", ci)
        for action in (setup_bun, setup_rust, setup_zig):
            self.assertIn("runner.environment == 'self-hosted'", action)
            self.assertIn("runner.environment != 'self-hosted'", action)
        for expected in (
            "bun --version",
            "zig version",
            "rustup component list --installed",
            "rustup target list --installed",
            "cargo nextest --version",
            "command -v llvm-nm",
            "libcairo2-dev",
            "command -v fd",
            "command -v rg",
        ):
            self.assertIn(expected, verifier)
        self.assertNotIn("rustc --version | grep", verifier)
        self.assertIn("(-x86_64-unknown-linux-gnu)?( |$)", verifier)
        self.assertIn("awk 'NR == 1 {print $2}'", verifier)

    def test_manual_burst_selects_only_four_or_six_distinct_slots(self) -> None:
        workflow = (WORKFLOWS / "compute-benchmark.yml").read_text(encoding="utf-8")
        route = workflow.split("        id: route\n", 1)[1].split("\n  workload:", 1)[0]
        self.assertIn("BURST_SLOTS: ${{ inputs.burst_slots }}", route)
        script = textwrap.dedent(route.split("        run: |\n", 1)[1])
        env = {
            **os.environ,
            "CACHE_STATE": "cold",
            "EXPERIMENT": "d16-burst",
            "FILE_WORKERS": "1",
            "PAIR_ID": "2",
            "SOURCE_SHA": "a" * 40,
            "STABLE_IMAGE_DIGEST": "ghcr.io/f5-sales-demo/self-hosted-runner@sha256:"
            + "b" * 64,
        }
        bash = shutil.which("bash")
        if bash is None:
            self.fail("Bash is required for compute burst qualification tests")
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "outputs"
            for supplied, expected in (("", 4), ("4", 4), ("6", 6), ("5", 0)):
                with self.subTest(slots=supplied):
                    output.write_text("", encoding="utf-8")
                    result = subprocess.run(  # noqa: S603 - executes the checked-in workflow step
                        [bash, "-c", script],
                        env={
                            **env,
                            "BURST_SLOTS": supplied,
                            "GITHUB_OUTPUT": str(output),
                        },
                        check=False,
                    )
                    lines = output.read_text(encoding="utf-8").splitlines()
                    if not expected:
                        self.assertNotEqual(0, result.returncode)
                        self.assertEqual([], lines)
                        continue
                    self.assertEqual(0, result.returncode)
                    values = dict(line.split("=", 1) for line in lines)
                    self.assertEqual("xcsh-compute", values["runner_label"])
                    self.assertEqual(str(expected), values["max_parallel"])
                    self.assertEqual(
                        [
                            {"sample": f"2-slot-{slot}"}
                            for slot in range(1, expected + 1)
                        ],
                        json.loads(values["matrix"])["include"],
                    )

    def test_burst_slots_reach_both_frozen_harness_steps(self) -> None:
        bash = shutil.which("bash")
        if bash is None:
            self.fail("Bash is required for compute burst qualification tests")
        scripts = ROOT / "scripts"
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "outputs"
            for filename, args in (
                ("runner-optimization-profile.sh", ["0", str(output)]),
                (
                    "prepare-runner-optimization-toolchain.sh",
                    [str(output), str(scripts / "verify-self-hosted-tools.sh")],
                ),
            ):
                for slot, status in ((4, 1), (6, 1), (7, 2)):
                    with self.subTest(script=filename, slot=slot):
                        result = subprocess.run(  # noqa: S603 - invokes checked-in harnesses
                            [
                                bash,
                                str(scripts / filename),
                                "d16-burst",
                                "cold",
                                f"2-slot-{slot}",
                                *args,
                                "all",
                                "a" * 40,
                            ],
                            cwd=ROOT,
                            env={
                                **os.environ,
                                "BUN_VERSION": "1.0.0",
                                "ZIG_VERSION": "0.0.0",
                                "RUSTUP_TOOLCHAIN": "stable",
                                "CARGO_NEXTEST_VERSION": "0.0.0",
                            },
                            capture_output=True,
                            text=True,
                            check=False,
                        )
                        self.assertEqual(status, result.returncode)
                        if status == 1:
                            self.assertIn(
                                "does not match expected source SHA", result.stderr
                            )
                        self.assertFalse(output.exists())

    def test_manual_benchmark_is_frozen_and_bounded(self) -> None:
        benchmark = (WORKFLOWS / "compute-benchmark.yml").read_text(encoding="utf-8")
        action = (
            ROOT / ".github/actions/runner-optimization-profile/action.yml"
        ).read_text(encoding="utf-8")
        legacy_setup = (
            ROOT / "scripts/prepare-runner-optimization-toolchain.sh"
        ).read_text(encoding="utf-8")
        profiler = (ROOT / "scripts/runner-optimization-profile.sh").read_text(
            encoding="utf-8"
        )
        runner = (ROOT / "scripts/run-ts-tests.ts").read_text(encoding="utf-8")
        self.assertIn("  workflow_dispatch:\n", benchmark)
        for input_name in ("source_sha", "experiment", "cache_state", "pair_id"):
            self.assertIn(f"      {input_name}:\n", benchmark)
        self.assertIn("file_workers:", benchmark)
        self.assertIn("integer 1 through 40", benchmark)
        self.assertIn("((file_workers > 40))", profiler)
        self.assertIn("ref: ${{ inputs.source_sha }}", benchmark)
        self.assertNotIn("  pull_request:\n", benchmark)
        self.assertIn("runner_label=xcsh-compute-16-vcpu-candidate", benchmark)
        self.assertIn("runner_label=xcsh-compute-32-vcpu-density-candidate", benchmark)
        self.assertIn("d16-parallel|f32-parallel)", benchmark)
        self.assertNotIn("xcsh-compute-f32-candidate", benchmark)
        self.assertNotIn("f32-burst", benchmark)
        self.assertIn(r"dkr\.ecr\.us-east-1\.amazonaws\.com", benchmark)
        self.assertIn("max_parallel=4", benchmark)
        self.assertIn('test "${RUNNER_IMAGE_DIGEST:', action)
        self.assertIn("source-sha:", action)
        self.assertIn("PROFILE_SOURCE_SHA: ${{ inputs.source-sha }}", action)
        self.assertIn(
            'harness_commit=$(git -C "$PROFILE_HARNESS_ROOT" rev-parse HEAD)',
            action,
        )
        self.assertNotIn("taiki-e/install-action@", action)
        self.assertIn("Profile legacy setup or baked verification", action)
        self.assertIn('if [[ "$experiment" == image-control ]]', legacy_setup)
        self.assertNotIn("FROZEN_SOURCE_SHA", legacy_setup)
        self.assertIn(
            '[[ "$expected_source_sha" =~ ^[0-9a-f]{40}$ ]] || usage', legacy_setup
        )
        self.assertIn(
            "checked-out source SHA $source_commit does not match expected source SHA $expected_source_sha",
            legacy_setup,
        )
        self.assertIn('"$PROFILE_PHASE_SET" "$PROFILE_SOURCE_SHA"', action)
        self.assertIn(
            "qualification harness SHA $harness_commit does not match expected source SHA $PROFILE_SOURCE_SHA",
            action,
        )
        self.assertIn("PROFILE_SOURCE_SHA: ${{ inputs.source-sha }}", action)
        self.assertIn('"$PROFILE_PHASE_SET" "$PROFILE_SOURCE_SHA"', action)
        self.assertIn("source-sha: ${{ inputs.source_sha }}", benchmark)
        self.assertNotIn("d8d2d2eba38a0c3964e4057eeaa78e2a4fd2449a", profiler)
        self.assertIn(
            '[[ "$expected_source_sha" =~ ^[0-9a-f]{40}$ ]] || usage', profiler
        )
        self.assertIn(
            "checked-out source SHA $source_commit does not match expected source SHA $expected_source_sha",
            profiler,
        )
        for experiment_consumer in (legacy_setup, profiler):
            self.assertIn(
                "d16-parallel | f32-parallel | d16-hardware",
                experiment_consumer,
            )
        self.assertIn("d16-parallel:* | f32-parallel:*)", profiler)
        self.assertIn(
            '[[ "$experiment" != d16-parallel && "$experiment" != f32-parallel ]]',
            profiler,
        )
        self.assertIn("profile_phase=setup", legacy_setup)
        self.assertIn('profile_phase="setup-$phase_set"', legacy_setup)
        self.assertIn(
            'REQUIRED_PHASES = ["setup", "install", "native", "test-typescript", "test-rust"]',
            (ROOT / "scripts/validate-performance-qualification.ts").read_text(
                encoding="utf-8"
            ),
        )
        for pinned_value in (
            "BUN_VERSION=1.4.5",
            "BUN_SHA256=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb",
            "ZIG_VERSION=0.16.0",
            "ZIG_SHA256=70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00",
            "RUST_TOOLCHAIN=nightly-2026-09-03",
            "CARGO_NEXTEST_VERSION=0.9.143",
            "CARGO_NEXTEST_SHA256=66786b9abe23920d022a182d1416b1bbc8130dd4872a9553d76985a1708dcd1e",
            "LLVM_DEB_VERSION=18.1.3-1ubuntu1",
            "LLVM_DEB_SHA256=139cb82e16e75fcdd4a56562804ff9bfb482b65d0929580d621d28088075a27e",
            "UBUNTU_SNAPSHOT=20260810T000000Z",
        ):
            self.assertIn(pinned_value, legacy_setup)
        self.assertNotIn("sudo apt-get", legacy_setup)
        self.assertIn("dpkg-deb --extract", legacy_setup)
        self.assertIn("flags.push(`--parallel=${fileWorkers}`)", runner)
        self.assertIn('"--max-concurrency=2"', runner)
        self.assertIn("--concurrent is not supported", runner)
        self.assertIn("workers-${{ inputs.file-workers }}", action)

    def test_runner_qualification_records_real_output_and_resource_evidence(
        self,
    ) -> None:
        profiler = (ROOT / "scripts/runner-optimization-profile.sh").read_text(
            encoding="utf-8"
        )
        validator = (ROOT / "scripts/validate-performance-qualification.ts").read_text(
            encoding="utf-8"
        )
        for phase_function in (
            "profile_install()",
            "profile_native()",
            "profile_typescript()",
            "profile_rust()",
        ):
            self.assertIn(phase_function, profiler)
        self.assertIn('TARGET_VARIANTS="baseline modern"', profiler)
        self.assertIn("SOURCE_DATE_EPOCH=$(git show", profiler)
        self.assertIn("assignment_seconds", profiler)
        self.assertIn("profiled_node_seconds", profiler)
        self.assertIn("used_ratio", profiler)
        self.assertIn("sha256sum", profiler)
        self.assertIn("medianImprovement >= minimumMedianImprovement", validator)
        self.assertIn("candidateP95 <= baselineP95", validator)
        self.assertIn("maxPeakMemoryRatio < 0.8", validator)

    def test_dag_qualification_uses_one_image_and_real_job_dependencies(self) -> None:
        benchmark = (WORKFLOWS / "compute-benchmark.yml").read_text(encoding="utf-8")
        self.assertIn(
            "image-candidate|d16-serial|d16-parallel|d16-hardware|dag-control|dag-candidate)",
            benchmark,
        )
        self.assertIn("  dag-candidate-native:\n", benchmark)
        self.assertIn("  dag-candidate-rust:\n", benchmark)
        self.assertIn("    needs: [prepare, dag-candidate-native]\n", benchmark)
        self.assertIn(
            "    needs: [dag-candidate-typescript, dag-candidate-rust]\n", benchmark
        )
        self.assertIn("ci-native-manifest.ts verify", benchmark)
        self.assertIn("collect-dag-profile.ts", benchmark)

    def test_installs_and_cache_keys_remain_immutable(self) -> None:
        workflows = "\n".join(
            path.read_text(encoding="utf-8")
            for path in WORKFLOWS.glob("*.yml")
            if path.name != "compute-benchmark.yml"
        )
        self.assertNotIn("bun install --frozen-lockfile", workflows)
        self.assertNotIn('bun-version: "1.3', workflows)
        self.assertIn(
            "bun-1.4.5-${{ runner.environment }}-${{ runner.os }}-${{ runner.arch }}",
            workflows,
        )
        self.assertNotIn("lookup-only:", workflows)
        self.assertIn("actions/cache/restore@", workflows)
        prime = (WORKFLOWS / "dependency-cache-prime.yml").read_text(encoding="utf-8")
        self.assertIn("uses: actions/cache@", prime)
        self.assertNotIn("actions/cache/restore@", prime)
        self.assertIn(
            "key: rust-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('Cargo.lock', 'rust-toolchain.toml') }}",
            prime,
        )

    def test_bun_caches_are_isolated_by_runner_environment(self) -> None:
        cache_keys: list[tuple[str, str]] = []
        for path in WORKFLOWS.glob("*.yml"):
            lines = path.read_text(encoding="utf-8").splitlines()
            for index, line in enumerate(lines):
                if line.strip() != "path: ~/.bun/install/cache":
                    continue
                key_line = next(
                    (
                        candidate.strip()
                        for candidate in lines[index + 1 : index + 5]
                        if candidate.strip().startswith("key: ")
                    ),
                    None,
                )
                self.assertIsNotNone(
                    key_line,
                    f"{path.relative_to(ROOT)}:{index + 1} has no Bun cache key",
                )
                cache_keys.append((str(path.relative_to(ROOT)), key_line or ""))

        self.assertGreater(len(cache_keys), 0)
        expected_prefix = (
            "key: bun-1.4.5-${{ runner.environment }}-${{ runner.os }}-"
            "${{ runner.arch }}-"
        )
        expected_lock = "${{ hashFiles('**/bun.lock') }}"
        for workflow, key in cache_keys:
            self.assertTrue(
                key.startswith(expected_prefix),
                f"{workflow} can share a non-portable Bun cache across runner environments: {key}",
            )
            self.assertIn(expected_lock, key, f"{workflow} cache is not lock-pinned")

    def test_bun_cache_prime_covers_both_linux_runner_environments(self) -> None:
        prime = (WORKFLOWS / "dependency-cache-prime.yml").read_text(encoding="utf-8")
        self.assertIn("runs-on: xcsh-socketless", prime)
        self.assertIn("runs-on: ubuntu-24.04", prime)
        self.assertEqual(2, prime.count("path: ~/.bun/install/cache"))
        self.assertEqual(
            2,
            prime.count(
                "key: bun-1.4.5-${{ runner.environment }}-${{ runner.os }}-"
                "${{ runner.arch }}-${{ hashFiles('**/bun.lock') }}"
            ),
        )

    def test_cache_smoke_is_path_scoped_or_manual(self) -> None:
        smoke = (WORKFLOWS / "self-hosted-runner-cache-smoke.yml").read_text(
            encoding="utf-8"
        )
        self.assertIn("workflow_dispatch:", smoke)
        self.assertIn("    paths:\n", smoke)
        self.assertIn("scripts/ci-bun-install.sh", smoke)


if __name__ == "__main__":
    unittest.main()
