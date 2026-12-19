"""Offline contracts for the current source-qualified development toolchain."""

import json
import re
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class RuntimeToolchainContract(unittest.TestCase):
    def test_stable_release_selection_has_no_age_hold(self):
        configs = [
            ROOT / "bunfig.toml",
            *sorted((ROOT / "packages").glob("*/bunfig.toml")),
        ]
        for path in configs:
            with self.subTest(config=str(path.relative_to(ROOT))):
                config = tomllib.loads(path.read_text())
                install = config.get("install", {})
                assert install.get("minimumReleaseAge", 0) == 0
                assert "minimumReleaseAgeExcludes" not in install

    def test_container_bun_matches_the_selected_runtime(self):
        for name in ("Dockerfile.alpine", "Dockerfile.debian"):
            with self.subTest(dockerfile=name):
                dockerfile = (ROOT / name).read_text()
                assert "COPY package.json /opt/xcsh-package.json" in dockerfile
                assert "--package-json /opt/xcsh-package.json" in dockerfile
                assert "--require-existing" in dockerfile
                for archive in ("bun-linux-x64-baseline.zip", "bun-linux-aarch64.zip"):
                    assert f'.assets.bun["{archive}"].sha256' in dockerfile
                assert "bun-v${BUN_VERSION}/bun-linux-${bun_arch}.zip" in dockerfile
                assert "bun_arch=x64-baseline" in dockerfile
                assert "bun_arch=aarch64" in dockerfile
                verify = dockerfile.index(
                    'echo "${bun_sha256}  bun.zip" | sha256sum -c -'
                )
                assert verify < dockerfile.index("unzip -q bun.zip")
                assert verify < dockerfile.index(
                    'install -D -m 0755 "bun-linux-${bun_arch}/bun"'
                )

    def test_current_runner_bun_matches_the_verified_artifact(self):
        script = (ROOT / "scripts/prepare-runner-optimization-toolchain.sh").read_text()
        assert "Shared Bun selection is required" in script
        assert 'test "$(bun --version)" = "$BUN_VERSION"' in script

    def test_project_declares_one_qualified_stable_bun(self):
        root = json.loads((ROOT / "package.json").read_text())
        assert re.fullmatch(r"bun@[0-9]+\.[0-9]+\.[0-9]+", root["packageManager"])

    def test_frozen_bun_types_resolve_to_one_version(self):
        lock = (ROOT / "bun.lock").read_text()
        runtime_types = set(re.findall(r'"(?:@types/)?bun-types@([0-9.]+)"', lock))
        wrapper_types = set(re.findall(r'"@types/bun@([0-9.]+)"', lock))
        assert len(runtime_types) == 1
        assert runtime_types == wrapper_types

    def test_normal_bootstrap_and_setup_action_select_current_bun(self):
        bootstrap = (ROOT / "scripts/ci-bun-install.sh").read_text()
        assert (
            '--project-bun-version --package-json "$workspace/package.json"'
            in bootstrap
        )
        action = (ROOT / ".github/actions/setup-bun/action.yml").read_text()
        assert '"$REQUESTED_BUN_VERSION" != "$BUN_VERSION"' in action

    def test_run_selection_downloads_only_on_retry_and_uploads_only_once(self):
        action = (ROOT / ".github/actions/select-toolchains/action.yml").read_text(
            encoding="utf-8"
        )
        restore = action.split("name: Reuse this run's selection on a retry", 1)[
            1
        ].split("    - name:", 1)[0]
        assert "if: github.run_attempt != '1'" in restore
        assert "continue-on-error:" not in restore
        assert "actions/download-artifact@" in restore
        assert "selection_args+=(--require-existing)" in action
        assert (
            "name: Publish the immutable run selection\n"
            "      if: github.run_attempt == '1'" in action
        )

    def test_qmd_patch_targets_the_selected_version(self):
        root = json.loads((ROOT / "package.json").read_text())
        lock = (ROOT / "bun.lock").read_text()
        qmd = re.search(r'"@tobilu/qmd": \["@tobilu/qmd@([^"]+)"', lock)
        assert qmd is not None
        for name, patch in root.get("patchedDependencies", {}).items():
            if name.startswith("@tobilu/qmd@"):
                assert name == "@tobilu/qmd@" + qmd.group(1)
                assert (ROOT / patch).is_file()


if __name__ == "__main__":
    unittest.main()
