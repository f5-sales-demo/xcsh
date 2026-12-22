# ruff: noqa: PT009, PT027 - these tests use the repository's standard-library unittest harness.
import hashlib
import importlib.util
import io
import json
import tempfile
import unittest
import urllib.error
from email.message import Message
from pathlib import Path
from unittest.mock import MagicMock, patch

SOURCE = Path(__file__).resolve().parents[1] / "scripts" / "resolve_toolchains.py"
SPEC = importlib.util.spec_from_file_location("resolve_toolchains", SOURCE)
if SPEC is None or SPEC.loader is None:
    IMPORT_ERROR = "Could not load the toolchain selection module"
    raise ImportError(IMPORT_ERROR)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class ToolchainSelectionTests(unittest.TestCase):
    def test_bun_resolution_uses_the_requested_stable_tag(self):
        release = {
            "tag_name": "bun-v1.5.0",
            "assets": [
                {
                    "name": "bun-linux-x64.zip",
                    "browser_download_url": "https://example.invalid/bun.zip",
                    "digest": "sha256:" + "a" * 64,
                }
            ],
        }
        fetch = MagicMock(return_value=json.dumps(release).encode())
        self.assertEqual(
            MODULE.resolve_bun(fetch, "1.5.0"),
            {
                "bun-linux-x64.zip": {
                    "url": "https://example.invalid/bun.zip",
                    "sha256": "a" * 64,
                }
            },
        )
        fetch.assert_called_once_with(
            "https://api.github.com/repos/oven-sh/bun/releases/tags/bun-v1.5.0"
        )
        with self.assertRaisesRegex(ValueError, "does not match"):
            MODULE.resolve_bun(fetch, "1.5.1")

    def test_release_authentication_stays_on_the_github_api(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = b"metadata"
        with (
            patch.dict("os.environ", {"GITHUB_TOKEN": "test-github-token"}),
            patch.object(
                MODULE.urllib.request, "urlopen", return_value=response
            ) as opened,
        ):
            MODULE.fetch_bytes(
                "https://api.github.com/repos/oven-sh/bun/releases/tags/bun-v1.5.0"
            )
            self.assertEqual(
                opened.call_args.args[0].get_header("Authorization"),
                "Bearer test-github-token",
            )
            MODULE.fetch_bytes("https://nodejs.org/dist/index.json")
            self.assertIsNone(opened.call_args.args[0].get_header("Authorization"))

    def test_github_rate_limit_retries_using_retry_after(self):
        url = "https://api.github.com/repos/oven-sh/bun/releases/tags/bun-v1.5.0"
        headers = Message()
        headers["Retry-After"] = "1"
        limited = urllib.error.HTTPError(
            url,
            403,
            "Forbidden",
            headers,
            io.BytesIO(b'{"message":"secondary rate limit"}'),
        )
        response = MagicMock()
        response.__enter__.return_value.read.return_value = b"metadata"
        with (
            patch.object(
                MODULE.urllib.request, "urlopen", side_effect=[limited, response]
            ) as opened,
            patch("time.sleep") as slept,
        ):
            self.assertEqual(MODULE.fetch_bytes(url), b"metadata")
        self.assertEqual(opened.call_count, 2)
        slept.assert_called_once_with(1)

    def test_github_retry_after_is_bounded(self):
        url = "https://api.github.com/repos/oven-sh/bun/releases/tags/bun-v1.5.0"
        headers = Message()
        headers["Retry-After"] = "600"
        limited = urllib.error.HTTPError(
            url,
            403,
            "Forbidden",
            headers,
            io.BytesIO(b'{"message":"secondary rate limit"}'),
        )
        response = MagicMock()
        response.__enter__.return_value.read.return_value = b"metadata"
        with (
            patch.object(
                MODULE.urllib.request, "urlopen", side_effect=[limited, response]
            ),
            patch("time.sleep") as slept,
        ):
            self.assertEqual(MODULE.fetch_bytes(url), b"metadata")
        slept.assert_called_once_with(300.0)

    def test_github_secondary_limit_body_retries_without_header(self):
        url = "https://api.github.com/repos/oven-sh/bun/releases/tags/bun-v1.5.0"
        limited = urllib.error.HTTPError(
            url,
            403,
            "Forbidden",
            Message(),
            io.BytesIO(b'{"message":"API rate limit exceeded for installation"}'),
        )
        response = MagicMock()
        response.__enter__.return_value.read.return_value = b"metadata"
        with (
            patch.object(
                MODULE.urllib.request, "urlopen", side_effect=[limited, response]
            ) as opened,
            patch("time.sleep") as slept,
        ):
            self.assertEqual(MODULE.fetch_bytes(url), b"metadata")
        self.assertEqual(opened.call_count, 2)
        slept.assert_called_once_with(60.0)

    def test_public_github_permission_denial_falls_back_without_token(self):
        url = "https://api.github.com/repos/oven-sh/bun/releases/tags/bun-v1.5.0"
        forbidden = urllib.error.HTTPError(
            url,
            403,
            "Forbidden",
            Message(),
            io.BytesIO(b'{"message":"Resource not accessible by integration"}'),
        )
        response = MagicMock()
        response.__enter__.return_value.read.return_value = b"metadata"
        with (
            patch.dict("os.environ", {"GITHUB_TOKEN": "test-github-token"}),
            patch.object(
                MODULE.urllib.request, "urlopen", side_effect=[forbidden, response]
            ) as opened,
            patch("time.sleep") as slept,
        ):
            self.assertEqual(MODULE.fetch_bytes(url), b"metadata")
        self.assertEqual(opened.call_count, 2)
        self.assertEqual(
            opened.call_args_list[0].args[0].get_header("Authorization"),
            "Bearer test-github-token",
        )
        self.assertIsNone(opened.call_args_list[1].args[0].get_header("Authorization"))
        slept.assert_not_called()

    def test_github_permission_denial_does_not_retry(self):
        url = "https://api.github.com/repos/private/repo/releases/latest"
        forbidden = urllib.error.HTTPError(
            url,
            403,
            "Forbidden",
            Message(),
            io.BytesIO(b'{"message":"Resource not accessible by integration"}'),
        )
        with (
            patch.dict("os.environ", {"GITHUB_TOKEN": "test-github-token"}),
            patch.object(
                MODULE.urllib.request, "urlopen", side_effect=forbidden
            ) as opened,
            patch("time.sleep") as slept,
            self.assertRaises(urllib.error.HTTPError),
        ):
            MODULE.fetch_bytes(url)
        self.assertEqual(opened.call_count, 1)
        slept.assert_not_called()

    def test_nextest_searches_a_second_page_when_metadata_fills_the_first(self):
        tag = "cargo-nextest-0.9.152"
        archive = tag + "-x86_64-unknown-linux-gnu.tar.gz"
        urls = []

        def fetch(url):
            urls.append(url)
            if url.endswith("page=1"):
                return json.dumps(
                    [
                        {"tag_name": f"nextest-metadata-0.15.{index}", "assets": []}
                        for index in range(30)
                    ]
                ).encode()
            return json.dumps(
                [
                    {
                        "tag_name": tag,
                        "assets": [
                            {
                                "name": archive,
                                "browser_download_url": "https://example.test/"
                                + archive,
                                "digest": "sha256:" + "a" * 64,
                            }
                        ],
                    }
                ]
            ).encode()

        version, assets = MODULE.resolve_nextest(fetch)
        self.assertEqual(version, "0.9.152")
        self.assertIn(archive, assets)
        self.assertEqual(len(urls), 2)

    def test_node_resolves_the_declared_release_without_querying_latest(self):
        version = MODULE.project_node_version()
        digest = "a" * 64
        archive = f"node-v{version}-linux-x64.tar.xz"

        def fetch(url):
            self.assertEqual(url, f"https://nodejs.org/dist/v{version}/SHASUMS256.txt")
            return f"{digest}  {archive}\n".encode()

        self.assertEqual(MODULE.resolve_node(fetch), (version, {archive: digest}))

    def test_latest_stable_zig_excludes_prereleases(self):
        self.assertEqual(
            MODULE.latest_zig({"master": {}, "0.17.1": {}, "0.16.0": {}}), "0.17.1"
        )
        with self.assertRaises(ValueError):
            MODULE.stable_version("1.100.0-nightly")

    def test_nextest_selects_the_latest_stable_cli_from_mixed_releases(self):
        tag = "cargo-nextest-0.9.152"
        archive = tag + "-x86_64-unknown-linux-gnu.tar.gz"
        url = f"https://github.com/nextest-rs/nextest/releases/download/{tag}/{archive}"
        releases = [
            {"tag_name": "nextest-metadata-0.15.2", "assets": []},
            {"tag_name": "nextest-runner-0.130.0", "assets": []},
            {"tag_name": "cargo-nextest-0.9.153-b.1", "prerelease": True},
            {"tag_name": "cargo-nextest-0.9.153", "draft": True},
            {"tag_name": "cargo-nextest-0.9.151", "assets": []},
            {
                "tag_name": tag,
                "assets": [
                    {
                        "name": archive,
                        "browser_download_url": url,
                        "digest": "sha256:" + "a" * 64,
                    },
                    {"name": archive + ".sha256", "digest": "sha256:" + "b" * 64},
                    {"name": "other.tar.gz", "digest": "sha256:" + "c" * 64},
                    {"name": tag + "-invalid.zip", "digest": "sha256:invalid"},
                ],
            },
        ]

        fetch = MagicMock(return_value=json.dumps(releases).encode())
        self.assertEqual(
            MODULE.resolve_nextest(fetch),
            ("0.9.152", {archive: {"url": url, "sha256": "a" * 64}}),
        )
        fetch.assert_called_once_with(
            "https://api.github.com/repos/nextest-rs/nextest/releases?per_page=30&page=1"
        )

    def test_nextest_rejects_an_inventory_without_a_stable_cli(self):
        fetch = MagicMock(return_value=b'[{"tag_name":"nextest-metadata-0.15.2"}]')
        with self.assertRaisesRegex(ValueError, "No stable Cargo Nextest CLI release"):
            MODULE.resolve_nextest(fetch)

    def test_malformed_rustup_manifest_is_rejected(self):
        manifest = b'[pkg.rust]\nversion = "1.100.1 (stable)"\n'
        digest = hashlib.sha256(manifest).hexdigest().encode()

        def fetch(url):
            if url.endswith("channel-rust-stable.toml.sha256"):
                return digest
            if url.endswith("channel-rust-stable.toml"):
                return manifest
            return b"missing-version = true"

        with self.assertRaisesRegex(ValueError, "Rustup stable manifest"):
            MODULE.resolve_rust(fetch)

    def test_cached_selection_is_reused_without_network(self):
        selection = {
            "schemaVersion": 1,
            "bun": "1.4.5",
            "node": MODULE.project_node_version(),
            "rust": "1.100.1",
            "zig": "0.17.1",
            "assets": {
                "bun": {
                    "archive": {"url": "https://github.com/archive", "sha256": "a" * 64}
                },
                "zig": {
                    "archive": {
                        "url": "https://ziglang.org/archive",
                        "sha256": "b" * 64,
                    }
                },
            },
        }
        selection["identity"] = hashlib.sha256(
            json.dumps(selection, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
        with tempfile.TemporaryDirectory(prefix="xcsh-toolchain-test-") as temporary:
            path = Path(temporary) / "selection.json"
            path.write_text(json.dumps(selection))

            def forbidden(_url):
                self.fail("A selected run must not query releases again")

            self.assertEqual(
                MODULE.load_or_resolve(path, forbidden, bun="1.4.5"), selection
            )
            with self.assertRaisesRegex(ValueError, "shared Bun selection differs"):
                MODULE.load_or_resolve(
                    path, forbidden, bun="1.5.0", require_existing=True
                )
            refreshed = {**selection, "bun": "1.5.0"}
            with patch.object(MODULE, "resolve", return_value=refreshed) as resolve:
                self.assertEqual(
                    MODULE.load_or_resolve(path, forbidden, bun="1.5.0"), refreshed
                )
                resolve.assert_called_once_with(forbidden, "1.5.0")
            self.assertEqual(json.loads(path.read_text()), refreshed)

            path.write_text(json.dumps(selection))
            with patch.object(MODULE, "project_node_version", return_value="99.0.0"):
                self.assertEqual(
                    MODULE.load_or_resolve(
                        path, forbidden, bun="1.4.5", require_existing=True
                    ),
                    selection,
                )
                with patch.object(MODULE, "resolve", return_value=refreshed) as resolve:
                    MODULE.load_or_resolve(path, forbidden, bun="1.4.5")
                    resolve.assert_called_once_with(forbidden, "1.4.5")

    def test_modified_selection_is_rejected(self):
        with self.assertRaises(ValueError):
            MODULE.validate(
                {
                    "schemaVersion": 1,
                    "bun": "1.4.5",
                    "node": "26.14.0",
                    "rust": "1.100.1",
                    "zig": "0.17.1",
                    "identity": "0" * 64,
                }
            )


if __name__ == "__main__":
    unittest.main()


class GithubEnvironmentTests(unittest.TestCase):
    def test_environment_values_are_single_line_before_publication(self):
        selection = {
            "bun": "1.4.5",
            "node": "26.14.0",
            "rust": "1.100.1",
            "zig": "0.17.1",
            "nextest": "0.9.152",
            "identity": "a" * 64,
            "assets": {"zig": {"aarch64-macos": {"sha256": "b" * 64}}},
        }
        with tempfile.TemporaryDirectory(prefix="xcsh-env-test-") as temporary:
            environment = MODULE.github_environment(
                selection, Path(temporary) / "selection.json"
            )
        self.assertEqual(environment["BUN_VERSION"], "1.4.5")
        cache_identity = environment["XCSH_ZIG_ARCHIVE_IDENTITY"]
        selection_path = Path("selection.json")
        newer_bun = {**selection, "bun": "1.4.6", "identity": "c" * 64}
        self.assertEqual(
            MODULE.github_environment(newer_bun, selection_path)[
                "XCSH_ZIG_ARCHIVE_IDENTITY"
            ],
            cache_identity,
        )
        different_archive = {
            **selection,
            "assets": {"zig": {"aarch64-macos": {"sha256": "d" * 64}}},
        }
        self.assertNotEqual(
            MODULE.github_environment(different_archive, selection_path)[
                "XCSH_ZIG_ARCHIVE_IDENTITY"
            ],
            cache_identity,
        )
        self.assertEqual(
            environment["XCSH_TOOLCHAIN_SCRIPTS_ROOT"], str(SOURCE.parent.parent)
        )
        with self.assertRaisesRegex(ValueError, "single-line"):
            MODULE.github_environment(
                selection, Path("example-selection\nNODE_OPTIONS=unsafe.json")
            )
