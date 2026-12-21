# ruff: noqa: PT009 - repository workflow tests use unittest.
import json
import os
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BOOTSTRAP = ROOT / "scripts/ci-bun-install.sh"
ACTION = ROOT / ".github/actions/linux-cargo-dependencies"
WORKFLOWS = ROOT / ".github/workflows"


class DependencyCachePrewarmerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="xcsh-primer-test-"))
        self.addCleanup(shutil.rmtree, self.root)
        self.tools = self.root / "tools"
        self.tools.mkdir()
        self.env = {
            **os.environ,
            "PATH": str(self.tools) + os.pathsep + os.environ["PATH"],
        }

    def command(self, args, cwd=None, **env):
        return subprocess.run(  # noqa: S603 - commands and executables are owned fixtures.
            args,
            cwd=cwd or self.root,
            env={**self.env, **env},
            capture_output=True,
            text=True,
            check=False,
        )

    def executable(self, name, contents):
        helper = self.tools / name
        helper.write_text(contents)
        helper.chmod(0o755)

    def step(self, action, name, **env):
        step = action.split(f"    - name: {name}\n", 1)[1].split("\n    - ", 1)[0]
        shell = textwrap.dedent(step.split("      run: |\n", 1)[1])
        result = self.command(["bash", "-c", shell], **env)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_package_only_bootstrap_avoids_corpus_and_keeps_frozen_checks(self):
        version = "1.5.0"
        file = self.root / "bun.lock"
        file.write_text("{}")
        (self.root / "package.json").write_text(
            json.dumps({"packageManager": f"bun@{version}"})
        )
        self.assertEqual(self.command(["git", "init", "-q"]).returncode, 0)
        self.assertEqual(
            self.command(["git", "add", "bun.lock", "package.json"]).returncode, 0
        )
        self.executable(
            "bun",
            f"""#!/usr/bin/env bash
set -eu
case "$1" in
  --version) printf '%s\\n' {version} ;;
  install)
    printf '%s\\n' "$*" >> "$TRACE"
    if [ "${{DAMAGE_LOCK:-0}}" = 1 ]; then printf 'changed' > "$3/bun.lock"; fi
    ;;
  */scripts/managed-mac-development.ts) ;;
  scripts/ensure-dev-documentation.ts) echo 'corpus fixture unavailable' >&2; exit 97 ;;
  *) exit 2 ;;
esac
""",
        )
        trace = str(self.root / "trace")
        cmd = ["bash", str(BOOTSTRAP)]
        common = {
            "TRACE": trace,
            "BUN_VERSION": version,
            "XCSH_EXPECTED_BUN_VERSION": version,
        }
        normal = self.command(cmd, **common, XCSH_CI_INSTALL_DEPENDENCIES_ONLY="0")
        self.assertIn("corpus fixture unavailable", normal.stderr)
        prime = self.command(cmd, **common, XCSH_CI_INSTALL_DEPENDENCIES_ONLY="1")
        self.assertEqual(prime.returncode, 0, prime.stderr)
        self.assertIn("--frozen-lockfile", Path(trace).read_text())
        self.assertEqual(file.read_text(), "{}")
        changed = self.command(
            cmd, **common, XCSH_CI_INSTALL_DEPENDENCIES_ONLY="1", DAMAGE_LOCK="1"
        )
        self.assertIn(
            "bun install modified package.json or bun.lock",
            changed.stderr,
            (changed.returncode, changed.stdout, file.read_text()),
        )
        self.assertNotEqual(changed.returncode, 0)

    def test_linux_cargo_archive_restores_into_a_different_cargo_home(self):
        action = (ACTION / "action.yml").read_text()
        producer = self.root / "producer cargo"
        consumer = self.root / "consumer cargo"
        archive = self.root / ".xcsh-linux-cargo-dependencies"
        producer.mkdir()
        (producer / "config.toml").touch()
        self.executable(
            "cargo",
            """#!/usr/bin/env bash
set -eu
case "$*" in
  'fetch --locked')
    mkdir -p "$CARGO_HOME/registry/cache" "$CARGO_HOME/git/db/dependency"
    printf 'crate' > "$CARGO_HOME/registry/cache/example.crate"
    printf 'repository' > "$CARGO_HOME/git/db/dependency/HEAD"
    ;;
  'fetch --locked --offline')
    test -f "$CARGO_HOME/registry/cache/example.crate"
    test -f "$CARGO_HOME/git/db/dependency/HEAD"
    ;;
  *) exit 2 ;;
esac
""",
        )
        env = {
            "GITHUB_ACTION_PATH": str(ACTION),
            "GITHUB_WORKSPACE": str(self.root),
            "GITHUB_OUTPUT": str(self.root / "outputs"),
            "RUSTUP_TOOLCHAIN": "1.100.1",
        }
        self.step(
            action,
            "Select the Linux Cargo cache paths",
            **env,
            CARGO_HOME=str(producer),
        )
        self.assertIn(f"cargo_home={producer}\n", (self.root / "outputs").read_text())
        self.step(
            action,
            "Fetch and stage locked Linux Cargo dependencies",
            **env,
            CARGO_HOME=str(producer),
            ACTUAL_CARGO_HOME=str(producer),
        )
        self.assertEqual(
            (archive / "registry/cache/example.crate").read_text(), "crate"
        )
        self.assertFalse((archive / "config.toml").exists())
        self.step(
            action,
            "Install restored Linux Cargo dependencies",
            **env,
            CARGO_HOME=str(consumer),
            ACTUAL_CARGO_HOME=str(consumer),
        )
        self.step(
            action,
            "Verify locked Linux Cargo dependencies offline",
            **env,
            CARGO_HOME=str(consumer),
        )
        self.step(action, "Remove the Linux Cargo archive staging directory", **env)
        self.assertFalse(archive.exists())
        self.assertEqual(
            (consumer / "git/db/dependency/HEAD").read_text(), "repository"
        )

    def test_primer_and_eks_ci_use_the_same_linux_cargo_archive(self):
        primer = (WORKFLOWS / "dependency-cache-prime.yml").read_text()
        ci = (WORKFLOWS / "ci.yml").read_text()
        action = (ACTION / "action.yml").read_text()
        self.assertEqual(primer.count('XCSH_CI_INSTALL_DEPENDENCIES_ONLY: "1"'), 2)
        use = "uses: $/.github/actions/linux-cargo-dependencies"
        self.assertIn(use, primer)
        blocks = re.split(r"(?m)^  ([a-z][\w-]*):\n", ci.partition("\njobs:\n")[2])
        consumers = {
            job
            for job, block in zip(blocks[1::2], blocks[2::2], strict=True)
            if use in block
        }
        self.assertEqual(
            consumers,
            {"native-linux-x64-baseline", "native-linux-x64-modern", "test-rust"},
        )
        self.assertIn("env.RUSTUP_TOOLCHAIN", action)
        self.assertIn("hashFiles('Cargo.lock', 'Cargo.toml'", action)
        self.assertIn("key: ${{ steps.restore.outputs.cache-primary-key }}", action)


if __name__ == "__main__":
    unittest.main()
