import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Text } from "@f5-sales-demo/pi-tui";
import { loadStartupReadme } from "../src/modes/components/startup-readme";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme } from "../src/modes/theme/theme";

let scratch: string;
let root: string;
let nested: string;

function git(...args: string[]) {
	const result = Bun.spawnSync(["git", "-C", root, ...args]);
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

beforeEach(async () => {
	await initTheme(false);
	scratch = await mkdtemp(path.join(tmpdir(), "xcsh-startup-readme-"));
	root = path.join(scratch, "repo");
	nested = path.join(root, "a", "b");
	await mkdir(nested, { recursive: true });
	git("init");
	git("remote", "add", "origin", "git@github.com:example/repo.git");
});

afterEach(async () => {
	await rm(scratch, { recursive: true, force: true });
});

test("renders the worktree README as Markdown from the root and a nested launch directory", async () => {
	await writeFile(path.join(root, "README.md"), "# Repository\n\n- item\n\n\x60\x60\x60text\nliteral\n\x60\x60\x60");
	await writeFile(path.join(nested, "README.md"), "# Nested document");
	for (const launchDirectory of [root, nested]) {
		const markdown = await loadStartupReadme(launchDirectory, false);
		const output = markdown?.render(90).map(stripVTControlCharacters).join("\n");
		expect(output).toContain("Repository");
		expect(output).toContain("item");
		expect(output).toContain("literal");
		expect(output).not.toContain("# Repository");
		expect(output).not.toContain("Nested document");
	}
});

test("uses the linked worktree's working copy", async () => {
	await writeFile(path.join(root, "README.md"), "# Primary");
	git("add", "README.md");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-m", "fixture");
	const worktree = path.join(scratch, "linked");
	git("worktree", "add", "--detach", worktree, "HEAD");
	await writeFile(path.join(worktree, "README.md"), "# Linked");
	expect((await loadStartupReadme(worktree, false))?.sourceText).toBe("# Linked");
});

test("skips quiet startup, a missing README and non-GitHub origins", async () => {
	expect(await loadStartupReadme(root, false)).toBeUndefined();
	await writeFile(path.join(root, "README.md"), "# Hidden");
	expect(await loadStartupReadme(root, true)).toBeUndefined();
	git("remote", "set-url", "origin", "https://github.com.example.org/example/repo");
	expect(await loadStartupReadme(root, false)).toBeUndefined();
});

test("ignores symlinks and strips raw terminal controls", async () => {
	const filename = path.join(root, "README.md");
	const outside = path.join(scratch, "outside.md");
	await writeFile(outside, "# Private");
	await symlink(outside, filename);
	expect(await loadStartupReadme(root, false)).toBeUndefined();
	await rm(filename);
	await writeFile(
		filename,
		"# Header\x1b]52;c;dGVzdA==\x07\x1b[2J\u009b31m\runsafe\r\n\r\n![alt](https://example.com/image.png)",
	);
	const markdown = await loadStartupReadme(root, false);
	expect(markdown?.sourceText).not.toContain("\x1b");
	expect(markdown?.sourceText).not.toContain("\x07");
	expect(markdown?.sourceText).not.toContain("\r");
	expect(markdown?.sourceText).not.toContain("\u009b");
	expect(markdown?.render(90).join("\n")).not.toContain("]52;");
});

test("caps the number of bytes read", async () => {
	await writeFile(path.join(root, "README.md"), `${"x".repeat(100_000)} beyond the limit`);
	const markdown = await loadStartupReadme(root, false);
	expect(markdown?.sourceText).toHaveLength(64 * 1024 + "\n\n[README truncated]".length);
	expect(markdown?.sourceText).not.toContain("beyond the limit");
});

test("keeps one README ahead of the chat after transcript rebuild and resume", async () => {
	await writeFile(path.join(root, "README.md"), "# Startup documentation");
	let journal = "first";
	const viewport = new TranscriptViewport(
		() => journal,
		() => "",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender() {},
		},
	);
	const readme = await loadStartupReadme(root, false);
	expect(readme).toBeDefined();
	viewport.startup.addChild(readme!);
	viewport.addChild(new Text("First prompt", 0, 0));
	expect(viewport.render(90).join("\n")).toMatch(/Startup documentation[\s\S]*First prompt/);
	viewport.clear();
	journal = "resumed";
	viewport.addChild(new Text("Resumed prompt", 0, 0));
	const output = viewport.render(90).join("\n");
	expect(output).toMatch(/Startup documentation[\s\S]*Resumed prompt/);
	expect(output.match(/Startup documentation/g)).toHaveLength(1);
	expect(output).not.toContain("First prompt");
});
