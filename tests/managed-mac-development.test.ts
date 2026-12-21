import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import rootPackage from "../package.json";

const source = resolve(import.meta.dir, "..");

test.skipIf(process.platform !== "darwin")("managed Mac development commands stop before workspace or native work", () => {
	const fixture = mkdtempSync(join(tmpdir(), "xcsh-managed-mac-"));
	try {
		const cli = "packages/coding-agent/src/cli.ts";
		const readiness = "scripts/ensure-dev-native.ts";
		const nativeBuild = "packages/natives/scripts/build-native.ts";
		const files = [
			cli,
			"packages/coding-agent/src/cli-bootstrap.ts",
			"packages/coding-agent/src/prototype-identity.ts",
			nativeBuild,
			readiness,
			"scripts/check-installed-dependencies.ts",
			"scripts/ci-bun-install.sh",
			"scripts/ci-native-manifest.ts",
			"scripts/host-detect.ts",
			"scripts/managed-mac-development.ts",
		];
		for (const file of files) {
			const target = join(fixture, file);
			mkdirSync(dirname(target), { recursive: true });
			copyFileSync(join(source, file), target);
		}

		const marker = join(fixture, ".config/xcsh/managed-mac-development");
		mkdirSync(dirname(marker), { recursive: true });
		writeFileSync(marker, "");
		writeFileSync(join(fixture, "package.json"), JSON.stringify({
			scripts: {
				dev: rootPackage.scripts.dev,
				"ensure:dependencies": rootPackage.scripts["ensure:dependencies"],
				"install:dev": rootPackage.scripts["install:dev"],
			},
		}));
		writeFileSync(join(fixture, "packages/natives/package.json"), "{}");

		const commands = [
			{ args: ["run", "dev"], operation: "dependency repair" },
			{ args: ["run", "install:dev"], operation: "dependency bootstrap" },
			{ args: [cli, "--help"], operation: "CLI source execution" },
			{ args: ["packages/coding-agent/src/cli-bootstrap.ts", "--xcsh-native-markit-worker"], operation: "CLI source execution" },
			{ args: [readiness], operation: "native readiness" },
			{ args: [readiness, "--probe", fixture], operation: "native readiness" },
			{ args: [nativeBuild], operation: "native build" },
		];
		const env = { HOME: fixture, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
		for (const { args, operation } of commands) {
			const result = Bun.spawnSync([process.execPath, ...args], { cwd: fixture, env });
			expect(result.exitCode, args.join(" ")).toBe(1);
			expect(result.stderr.toString()).toContain(`Managed MacBook: ${operation} must run on the personal iMac`);
		}

		const bootstrap = Bun.spawnSync(["/bin/bash", "scripts/ci-bun-install.sh"], { cwd: fixture, env });
		expect(bootstrap.exitCode).toBe(1);
		expect(bootstrap.stderr.toString()).toContain("Managed MacBook: dependency bootstrap");
		expect(existsSync(join(fixture, "node_modules"))).toBe(false);

		rmSync(marker);
		const unmarked = Bun.spawnSync([process.execPath, "scripts/managed-mac-development.ts"], { cwd: fixture, env });
		expect(unmarked.exitCode).toBe(0);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});
