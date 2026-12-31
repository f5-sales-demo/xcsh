#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { $ } from "bun";
import manifest from "../packages/coding-agent/src/project-docs/release-manifest.json";

async function digest(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

async function download(url: string, folder: string, sha256: string): Promise<string> {
	const destination = join(folder, basename(new URL(url).pathname));
	const res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
	if (!res.ok || !res.body) throw new Error("Could not download " + url + " (" + res.status + ")");
	await Bun.write(destination, res);
	if (await digest(destination) !== sha256) throw new Error("SHA-256 mismatch for " + url);
	return destination;
}

const target = [process.platform, process.arch].join("-") as keyof typeof manifest.targets;
const platform = manifest.targets[target];
const [outputArgument, binaryArgument, ...unexpected] = process.argv.slice(2);
if (!platform || !outputArgument || unexpected.length)
	throw new Error("Usage: bun scripts/stage-docs-runtime.ts <new-output-directory> [xcsh-executable]");
const binary = binaryArgument ? resolve(binaryArgument) : undefined;
if (binary && !(await stat(binary)).isFile()) throw new Error("Expected a compiled xcsh executable.");
const output = resolve(outputArgument);
await mkdir(dirname(output), { recursive: true });
const work = await mkdtemp(join(dirname(output), ".xcsh-docs-stage-"));
try {
	const windows = process.platform === "win32";
	const stage = join(work, "stage");
	const runtime = binary ? join(stage, windows ? "bin/docs-runtime" : "libexec/docs-runtime") : stage;
	await mkdir(runtime, { recursive: true });
	const nodeBase = "node-v" + manifest.node + "-" + platform.nodePlatform;
	const nodeFile = nodeBase + (windows ? ".zip" : ".tar.gz");
	const chromeBase = "chrome-headless-shell-" + platform.chromiumPlatform;
	const chromeUrl = [
		"https://storage.googleapis.com/chrome-for-testing-public", manifest.chromium, platform.chromiumPlatform, chromeBase + ".zip",
	].join("/");
	const archives = await Promise.allSettled([
		download("https://nodejs.org/dist/v" + manifest.node + "/" + nodeFile, work, platform.nodeSha256),
		download(chromeUrl, work, platform.chromiumSha256),
		download(
			"https://codeload.github.com/f5-sales-demo/docs-builder/tar.gz/" + manifest.builder.source,
			work,
			manifest.builder.sourceSha256,
		),
	]);
	if (archives.some(result => result.status === "rejected"))
		throw new AggregateError(archives.flatMap(result => result.status === "rejected" ? [result.reason] : []), "Docs runtime download failed.");
	const artifact = (index: number) => (archives[index] as PromiseFulfilledResult<string>).value;
	const builder = join(runtime, "builder");
	await mkdir(builder);
	if (windows) {
		await $`tar -xf ${artifact(0)} -C ${work}`;
		await $`tar -xf ${artifact(1)} -C ${work}`;
	} else {
		await $`tar -xzf ${artifact(0)} -C ${work}`;
		await $`unzip -q ${artifact(1)} -d ${work}`;
	}
	await $`tar -xzf ${artifact(2)} --strip-components=1 -C ${builder}`;
	await rename(join(work, chromeBase), join(runtime, "chromium"));
	const nodeTree = join(work, nodeBase);
	const node = windows ? join(nodeTree, "node.exe") : join(nodeTree, "bin", "node");
	const npm = windows ? join(nodeTree, "node_modules/npm/bin/npm-cli.js") : join(nodeTree, "lib/node_modules/npm/bin/npm-cli.js");
	const env = {
		...process.env,
		PATH: dirname(node) + (windows ? ";" : ":") + process.env.PATH,
		PUPPETEER_SKIP_DOWNLOAD: "true",
		PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: "true",
		npm_config_cache: join(work, "npm-cache"),
	};
	const pkg = await Bun.file(join(builder, "package.json")).json();
	if (pkg.version !== manifest.builder.version) throw new Error("Unexpected docs-builder package version.");
	const theme = join(builder, "vendor/npm", "docs-theme-" + manifest.builder.theme + ".tgz");
	const integrity = "sha512-" + createHash("sha512").update(await Bun.file(theme).bytes()).digest("base64");
	if (integrity !== manifest.builder.themeIntegrity) throw new Error("Unexpected docs-builder theme digest.");
	await $`${node} ${npm} run cache:seed`.cwd(builder).env(env);
	await $`${node} ${npm} ci --legacy-peer-deps --prefer-offline --no-audit --no-fund`.cwd(builder).env(env);
	await copyFile(join(builder, "docker/entrypoint.sh"), join(builder, "entrypoint.sh"));
	await mkdir(join(builder, "public"), { recursive: true });
	await copyFile(join(builder, "node_modules/@f5-sales-demo/docs-theme/assets/f5-logo.svg"), join(builder, "public/favicon.svg"));
	await copyFile(join(builder, "node_modules/@f5-sales-demo/docs-theme/src/content.config.ts"), join(builder, "src/content.config.ts"));
	await rm(join(builder, "src/content/docs"), { recursive: true, force: true });
	const executable = join(runtime, basename(node));
	await copyFile(node, executable);
	await chmod(executable, 0o755);
	await Bun.write(join(runtime, "release-manifest.json"), JSON.stringify({ ...manifest, target }) + "\n");
	for (const cache of [".vite", ".vite-temp", ".astro"]) {
		await mkdir(join(builder, "node_modules", cache), { recursive: true });
	}
	if (binary) {
		const executable = join(stage, "bin", windows ? "xcsh.exe" : "xcsh");
		await mkdir(dirname(executable), { recursive: true });
		await copyFile(binary, executable);
		await chmod(executable, 0o755);
		await Bun.write(join(stage, "xcsh.sha256"), await digest(executable));
	}
	await rename(stage, output);
} finally {
	await rm(work, { recursive: true, force: true });
}
