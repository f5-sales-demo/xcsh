import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import {
	computeChecksums,
	createArchives,
	generateCask,
	publishTapCask,
	replaceTapDefinitions,
} from "../../../../scripts/ci-release-homebrew";
import { createMacOsProvenanceManifest } from "../../../../scripts/macos-release-provenance";

const testSignature = {
	authority: "Developer ID Application",
	teamIdentifier: "97ZYL78T5F",
	hardenedRuntime: true,
	trustedTimestamp: true,
	notarized: true,
	entitlements: [] as string[],
	architectures: ["arm64"],
};

describe("macOS Homebrew binary cask", () => {
	const armSha = "a".repeat(64);
	const intelSha = "b".repeat(64);
	const cask = generateCask(
		"19.99.0",
		"v19.99.0",
		new Map([
			["xcsh-darwin-x64.zip", intelSha],
			["xcsh-darwin-arm64.zip", armSha],
		]),
	);

	it("installs the signed ZIP for both macOS architectures", () => {
		expect(cask).toContain('cask "xcsh" do');
		expect(cask).toContain('arch arm: "arm64", intel: "x64"');
		expect(cask).toContain(`sha256 arm:   "${armSha}",\n         intel: "${intelSha}"`);
		expect(cask).toContain(
			'url "https://github.com/f5-sales-demo/xcsh/releases/download/v#{version}/xcsh-darwin-#{arch}.zip"',
		);
		expect(cask).not.toContain('depends_on formula: "ripgrep"');
		expect(cask).toContain('binary "bin/xcsh"');
	});

	it("uses non-privileged best-effort postflight recycling", () => {
		expect(cask).toContain("postflight_steps do");
		expect(cask).toContain('run "bin/xcsh", args: ["chrome", "recycle"], base: :staged_path');
		expect(cask).toContain('run "bin/xcsh", args: ["office", "recycle"], base: :staged_path');
		expect(cask).toContain('args: ["chrome", "recycle"]');
		expect(cask).toContain('args: ["office", "recycle"]');
		expect(cask.match(/sudo: false/g)?.length).toBe(2);
		expect(cask.match(/must_succeed: false/g)?.length).toBe(2);
	});

	it("contains no package or privileged uninstall behavior", () => {
		expect(cask).not.toMatch(/\.pkg\b/);
		expect(cask).not.toContain("pkgutil");
		expect(cask).not.toMatch(/^\s*pkg\s/m);
		expect(cask).not.toContain("uninstall");
		expect(cask).not.toContain("sudo: true");
	});

	it("refuses to publish without both architecture checksums", () => {
		expect(() => generateCask("19.99.0", "v19.99.0", new Map([["xcsh-darwin-arm64.zip", armSha]]))).toThrow(
			"Missing or invalid SHA-256 for xcsh-darwin-x64.zip",
		);
	});

	it("refuses a release tag that does not match the cask version", () => {
		expect(() =>
			generateCask(
				"19.99.0",
				"v19.98.0",
				new Map([
					["xcsh-darwin-arm64.zip", armSha],
					["xcsh-darwin-x64.zip", intelSha],
				]),
			),
		).toThrow("Release tag v19.98.0 does not match version 19.99.0");
	});
});

describe("Homebrew release archives", () => {
	it("creates deterministic macOS ZIPs with the Caskroom layout and source bytes", async () => {
		const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-homebrew-archive-test-"));
		const epochSeconds = 1_700_000_000;
		const armArchivePath = path.join(fixtureDir, "xcsh-darwin-arm64.zip");
		const intelArchivePath = path.join(fixtureDir, "xcsh-darwin-x64.zip");

		try {
			const binaryPath = path.join(fixtureDir, "xcsh-darwin-arm64");
			const addonPath = path.join(fixtureDir, "pi_natives.darwin-arm64.node");
			await Bun.write(binaryPath, "synthetic xcsh binary\n");
			await fs.chmod(binaryPath, 0o755);
			await Bun.write(addonPath, "synthetic native addon\n");
			await Bun.write(path.join(fixtureDir, "xcsh-darwin-x64"), "synthetic Intel xcsh binary\n");
			await fs.chmod(path.join(fixtureDir, "xcsh-darwin-x64"), 0o755);
			await Bun.write(path.join(fixtureDir, "pi_natives.darwin-x64-baseline.node"), "Intel baseline addon\n");
			await Bun.write(path.join(fixtureDir, "pi_natives.darwin-x64-modern.node"), "Intel modern addon\n");
			for (const arch of ["arm64", "x64"] as const) {
				const manifestNativeDir = path.join(fixtureDir, `manifest-${arch}`);
				await fs.mkdir(manifestNativeDir);
				for (const name of (await fs.readdir(fixtureDir)).filter(name =>
					name.startsWith(`pi_natives.darwin-${arch}`),
				)) {
					await fs.copyFile(path.join(fixtureDir, name), path.join(manifestNativeDir, name));
				}
				const manifest = await createMacOsProvenanceManifest({
					arch,
					version: "21.32.1",
					binaryPath: path.join(fixtureDir, `xcsh-darwin-${arch}`),
					nativeDir: manifestNativeDir,
					inspectSignature: async file => ({
						...testSignature,
						architectures: [arch === "arm64" ? "arm64" : "x86_64"],
						entitlements: file.endsWith(".node")
							? []
							: ["com.apple.security.cs.allow-jit", "com.apple.security.cs.allow-unsigned-executable-memory"],
					}),
				});
				await Bun.write(
					path.join(fixtureDir, `xcsh-darwin-${arch}.provenance.json`),
					`${JSON.stringify(manifest)}\n`,
				);
			}
			const options = {
				binariesDir: fixtureDir,
				dryRun: false,
				sourceDateEpoch: String(epochSeconds),
			};

			const started: string[] = [];
			let resolveBothStarted: (() => void) | undefined;
			const bothStarted = new Promise<void>((resolve, reject) => {
				resolveBothStarted = resolve;
				setTimeout(() => reject(new Error("Homebrew archive targets did not start concurrently")), 1_000);
			});
			await createArchives({
				...options,
				onArchiveStart: async arch => {
					started.push(arch);
					if (started.length === 2) resolveBothStarted?.();
					await bothStarted;
				},
			});
			expect(started.slice(0, 2).sort()).toEqual(["arm64", "x64"]);
			const firstArmArchive = await fs.readFile(armArchivePath);
			const firstIntelArchive = await fs.readFile(intelArchivePath);
			await createArchives(options);
			expect(await fs.readFile(armArchivePath)).toEqual(firstArmArchive);
			expect(await fs.readFile(intelArchivePath)).toEqual(firstIntelArchive);

			const armEntries = (await $`unzip -Z1 ${armArchivePath}`.text()).trim().split("\n");
			expect(armEntries).toEqual(["bin/xcsh", "libexec/pi_natives.darwin-arm64.node", "provenance/manifest.json"]);
			const intelEntries = (await $`unzip -Z1 ${intelArchivePath}`.text()).trim().split("\n");
			expect(intelEntries).toEqual([
				"bin/xcsh",
				"libexec/pi_natives.darwin-x64-baseline.node",
				"libexec/pi_natives.darwin-x64-modern.node",
				"provenance/manifest.json",
			]);

			const extractDir = path.join(fixtureDir, "extracted");
			await fs.mkdir(extractDir);
			await $`unzip -q ${armArchivePath} -d ${extractDir}`.quiet();
			const archivedBinaryPath = path.join(extractDir, "bin", "xcsh");
			const archivedAddonPath = path.join(extractDir, "libexec", "pi_natives.darwin-arm64.node");
			const archivedBinary = await fs.stat(archivedBinaryPath);
			expect(await fs.readFile(archivedBinaryPath)).toEqual(await fs.readFile(binaryPath));
			expect(await fs.readFile(archivedAddonPath)).toEqual(await fs.readFile(addonPath));
			expect(archivedBinary.mode & 0o111).not.toBe(0);
			expect(Math.floor(archivedBinary.mtimeMs / 1000)).toBe(epochSeconds);
		} finally {
			await fs.rm(fixtureDir, { recursive: true, force: true });
		}
	});

	it("computes architecture-specific ZIP checksums only", async () => {
		const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-homebrew-checksum-test-"));
		try {
			await Bun.write(path.join(fixtureDir, "xcsh-darwin-arm64.zip"), "arm archive");
			await Bun.write(path.join(fixtureDir, "xcsh-darwin-x64.zip"), "intel archive");
			await Bun.write(path.join(fixtureDir, "xcsh-linux-x64.tar.gz"), "obsolete archive");
			await Bun.write(path.join(fixtureDir, "xcsh-darwin-arm64.pkg"), "mdm package");

			const checksums = await computeChecksums({ binariesDir: fixtureDir });
			expect([...checksums.keys()]).toEqual(["xcsh-darwin-arm64.zip", "xcsh-darwin-x64.zip"]);
			expect(checksums.get("xcsh-darwin-arm64.zip")).toBe(
				new Bun.CryptoHasher("sha256").update("arm archive").digest("hex"),
			);
			expect(checksums.get("xcsh-darwin-x64.zip")).toBe(
				new Bun.CryptoHasher("sha256").update("intel archive").digest("hex"),
			);
		} finally {
			await fs.rm(fixtureDir, { recursive: true, force: true });
		}
	});
});

describe("Homebrew tap replacement", () => {
	it("stages cask-only updates without requiring the removed formula path", async () => {
		const source = await Bun.file(path.join(import.meta.dir, "../../../../scripts/ci-release-homebrew.ts")).text();
		expect(source).toContain(`git -C \${tapDir} add --all`);
		expect(source).not.toContain(`git -C \${tapDir} add --all -- xcsh.rb Casks/xcsh.rb`);
	});

	it("deletes the obsolete formula while replacing the cask", async () => {
		const tapDir = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-homebrew-tap-test-"));
		const replacementCask = generateCask(
			"19.99.0",
			"v19.99.0",
			new Map([
				["xcsh-darwin-x64.zip", "b".repeat(64)],
				["xcsh-darwin-arm64.zip", "a".repeat(64)],
			]),
		);
		try {
			await Bun.write(path.join(tapDir, "xcsh.rb"), "class Xcsh < Formula; end\n");
			await Bun.write(path.join(tapDir, "Casks", "xcsh.rb"), "old cask\n");

			await replaceTapDefinitions(tapDir, replacementCask);

			expect(await Bun.file(path.join(tapDir, "Casks", "xcsh.rb")).text()).toBe(replacementCask);
			await expect(fs.stat(path.join(tapDir, "xcsh.rb"))).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await fs.rm(tapDir, { recursive: true, force: true });
		}
	});
});

describe("Homebrew tap publication order", () => {
	const caskPath = "Casks/xcsh.rb";
	const cask = (version: string, hash = "a") =>
		generateCask(
			version,
			`v${version}`,
			new Map([
				["xcsh-darwin-arm64.dmg", hash.repeat(64)],
				["xcsh-darwin-x64.dmg", "b".repeat(64)],
			]),
		);

	async function localTap(
		definition: string,
		test: (remote: string, writer: string) => Promise<void>,
		file = caskPath,
	): Promise<void> {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-tap-order-test-"));
		try {
			const remote = path.join(directory, "remote.git");
			const writer = path.join(directory, "writer");
			await $`git init --bare --initial-branch=main ${remote}`.quiet();
			await $`git clone ${remote} ${writer}`.quiet();
			await $`git -C ${writer} config user.name "Fixture"`;
			await $`git -C ${writer} config user.email "fixture@example.test"`;
			await Bun.write(path.join(writer, file), definition);
			await $`git -C ${writer} add -- ${file}`;
			await $`git -C ${writer} commit -m "Seed tap"`.quiet();
			await $`git -C ${writer} push origin main`.quiet();
			await test(remote, writer);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	}

	async function liveCask(remote: string): Promise<string> {
		return $`git --git-dir=${remote} show ${`main:${caskPath}`}`.text();
	}

	it("rejects stale releases using numeric version ordering", async () => {
		await localTap(cask("26.11.10"), async remote => {
			await expect(publishTapCask(remote, cask("26.11.9"))).rejects.toThrow("26.11.10");
			expect(await liveCask(remote)).toBe(cask("26.11.10"));
		});
	});

	it("retains same-version cask repairs and no-op publication", async () => {
		await localTap(cask("26.11.1"), async remote => {
			await publishTapCask(remote, cask("26.11.1"));
			expect((await $`git --git-dir=${remote} rev-list --count main`.text()).trim()).toBe("1");
			await publishTapCask(remote, cask("26.11.1", "c"));
			expect(await liveCask(remote)).toBe(cask("26.11.1", "c"));
		});
	});

	it("checks the old formula before migrating to the cask", async () => {
		await localTap(
			'class Xcsh < Formula\n  version "26.11.1"\nend\n',
			async remote => {
				await expect(publishTapCask(remote, cask("26.11.0"))).rejects.toThrow("26.11.1");
				await publishTapCask(remote, cask("26.11.2"));
				expect(await liveCask(remote)).toBe(cask("26.11.2"));
				expect((await $`git --git-dir=${remote} ls-tree --name-only main`.text()).trim()).toBe("Casks");
			},
			"xcsh.rb",
		);
	});

	it("blocks publication when a current version cannot be determined", async () => {
		await localTap('cask "xcsh" do\n  version :latest\nend\n', async remote => {
			await expect(publishTapCask(remote, cask("26.11.1"))).rejects.toThrow(
				"Cannot determine the published version",
			);
			expect(await liveCask(remote)).toContain("version :latest");
		});
	});

	it("reports a rejection at an unchanged tap tip without retrying", async () => {
		await localTap(cask("26.11.0"), async remote => {
			await fs.writeFile(path.join(remote, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
			let attempts = 0;
			await expect(
				publishTapCask(remote, cask("26.11.1"), {
					beforePush: async () => {
						attempts++;
					},
				}),
			).rejects.toThrow("without a confirmed concurrent update");
			expect(attempts).toBe(1);
			expect(await liveCask(remote)).toBe(cask("26.11.0"));
		});
	});

	it.each(["26.11.1", "26.11.3"])("checks the winner of a concurrent push before publishing %s", async version => {
		await localTap(cask("26.11.0"), async (remote, writer) => {
			let attempts = 0;
			const publication = publishTapCask(remote, cask(version), {
				beforePush: async () => {
					if (++attempts !== 1) return;
					await Bun.write(path.join(writer, caskPath), cask("26.11.2"));
					await Bun.write(path.join(writer, "other.txt"), "concurrent change\n");
					await $`git -C ${writer} add -- ${caskPath} other.txt`;
					await $`git -C ${writer} commit -m "Another release advances the tap"`.quiet();
					await $`git -C ${writer} push origin main`.quiet();
				},
			});
			if (version === "26.11.1") {
				await expect(publication).rejects.toThrow("26.11.2");
				expect(attempts).toBe(1);
				expect(await liveCask(remote)).toBe(cask("26.11.2"));
			} else {
				await publication;
				expect(attempts).toBe(2);
				expect(await liveCask(remote)).toBe(cask(version));
			}
			expect(await $`git --git-dir=${remote} show main:other.txt`.text()).toBe("concurrent change\n");
		});
	});
});
