import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectDocsPane } from "../src/modes/components/project-docs-pane";
import { DocsPreview } from "../src/project-docs/preview";
import { type DocsSite, serveDocs } from "../src/project-docs/site";
import { docsHomepage, docsIdentity, snapshotDocs } from "../src/project-docs/source";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(directories.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function temp() {
	const root = await mkdtemp(join(tmpdir(), "xcsh-docs-test-"));
	directories.push(root);
	return root;
}

async function until(predicate: () => boolean) {
	for (let attempts = 0; attempts < 200; attempts++) {
		if (predicate()) return;
		await Bun.sleep(30);
	}
	throw new Error("Timed out waiting for Docs preview.");
}

describe("project Docs preview", () => {
	test("takes a private snapshot and selects the first supported homepage", async () => {
		const root = await temp();
		const docs = join(root, "docs");
		await Promise.all([
			Bun.write(join(docs, "en/index.mdx"), "# Fourth"),
			Bun.write(join(docs, "en/index.md"), "# Third"),
			Bun.write(join(docs, "index.mdx"), "# Second"),
			Bun.write(join(docs, "index.md"), "# First"),
			Bun.write(join(docs, "images/logo.svg"), "<svg/>"),
			Bun.write(join(root, "outside"), "external"),
		]);
		if (process.platform !== "win32") await symlink(join(root, "outside"), join(docs, "symlink"));
		expect(docsHomepage(docs)).toBe("index.md");
		const staged = join(root, "staged");
		const hash = await snapshotDocs(docs, staged);
		expect(await snapshotDocs(docs)).toBe(hash);
		expect(await Bun.file(join(staged, "index.md")).text()).toBe("# First");
		expect(await Bun.file(join(staged, "images/logo.svg")).text()).toBe("<svg/>");
		expect(await Bun.file(join(staged, "symlink")).exists()).toBe(false);
		await rm(join(docs, "index.md"));
		expect(docsHomepage(docs)).toBe("index.mdx");
		await rm(join(docs, "index.mdx"));
		expect(docsHomepage(docs)).toBe("en/index.md");
		await rm(join(docs, "en/index.md"));
		expect(docsHomepage(docs)).toBe("en/index.mdx");
	});

	test("switches page, asset and publication as one revision and retires prior origins", async () => {
		let cwd = await temp();
		const docs = join(cwd, "docs");
		let site: DocsSite | undefined;
		const built: string[] = [];
		const dirs: string[] = [];
		const pending = new Promise<void>(() => {});
		const preview = new DocsPreview({
			cwd: () => cwd,
			changed: () => {},
			removed: () => {
				site = undefined;
			},
			build: async ({ root, input, homepage }, signal) => {
				dirs.push(root);
				const mark = await Bun.file(join(input, homepage)).text();
				built.push(mark);
				if (mark === "broken") throw new Error("Invalid docs fixture");
				if (mark === "cancel") {
					await Promise.race([
						pending,
						new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })),
					]);
					signal.throwIfAborted();
				}
				await Promise.all([
					Bun.write(join(root, "site/index.html"), mark),
					Bun.write(join(root, "site/images/revision.txt"), mark),
					Bun.write(join(root, "site/llms.txt"), mark),
				]);
				if (await Bun.file(join(input, "fr/index.md")).exists())
					await Bun.write(join(root, "site/fr/index.html"), mark);
			},
			load: async ({ root }) => {
				const next = await serveDocs(join(root, "site"));
				return {
					activate: () => {
						site = next;
					},
					close: next.close,
				};
			},
		});
		async function revision(mark: string) {
			const active = site!;
			const paths = ["/", "/images/revision.txt", "/llms.txt"];
			for (const path of paths) {
				expect(await (await fetch(active.origin + path, { headers: active.headers })).text()).toBe(mark);
			}
			expect((await fetch(`${active.origin}/`)).status).toBe(404);
		}
		preview.start();
		try {
			expect(preview.available).toBe(false);
			await mkdir(docs);
			await until(() => preview.available);
			expect(preview.open()).toBe(true);
			await until(() => preview.message.startsWith("Add a homepage"));
			await Bun.write(join(docs, "index.md"), "one");
			await until(() => !!site);
			await revision("one");
			const first = site;
			await Bun.write(join(docs, "index.md"), "intermediate");
			await Bun.sleep(40);
			await Bun.write(join(docs, "index.md"), "two");
			await until(() => !!site && site !== first);
			await revision("two");
			expect(built).not.toContain("intermediate");
			const second = site;
			await Bun.write(join(docs, "index.md"), "broken");
			await until(() => preview.message === "Invalid docs fixture");
			expect(site).toBe(second);
			await revision("two");
			await Bun.write(join(docs, "fr/index.md"), "Français");
			await Bun.write(join(docs, "index.md"), "three");
			await until(() => !!site && site !== second);
			await revision("three");
			expect(await site!.hasRoute("/fr/")).toBe(true);
			const third = site;
			await rm(join(docs, "fr"), { recursive: true });
			await until(() => !!site && site !== third);
			expect(await site!.hasRoute("/fr/")).toBe(false);
			const next = await temp();
			await Bun.write(join(next, "docs/index.md"), "other project");
			cwd = next;
			await until(() => !preview.active);
			preview.open();
			await until(() => !!site);
			await revision("other project");
			const current = site;
			const replacement = join(cwd, "replacement");
			await Bun.write(join(replacement, "index.md"), "replacement");
			await rename(join(cwd, "docs"), join(cwd, "previous"));
			await rename(replacement, join(cwd, "docs"));
			await until(() => !preview.active || site !== current);
			if (!preview.active) preview.open();
			await until(() => !!site && site !== current);
			await revision("replacement");
			await Bun.write(join(cwd, "docs/index.md"), "cancel");
			await until(() => built.includes("cancel"));
			await rm(join(cwd, "docs"), { recursive: true });
			await until(() => !preview.available && !preview.active);
			expect(site).toBeUndefined();
		} finally {
			await preview.dispose();
		}
		for (const dir of dirs) expect(docsIdentity(dir)).toBeUndefined();
	}, 15_000);
});

test("the Docs divider grabs the pointer and resizes the split", () => {
	let focused = false;
	const pane = new ProjectDocsPane({
		cwd: () => "/unopened-project",
		measuredCells: () => false,
		showStatus: () => {},
		requestRender: () => {},
		focus: active => {
			focused = active;
		},
		openExternal: () => {},
	});
	pane.preview.active = true;
	const press = { button: 0, col: 40, row: 0, release: false, wheel: null, motion: false, leftClick: true };
	const initial = pane.layout(100, 52);
	pane.routeMouse(press, initial.rows, 40);
	expect(focused).toBe(true);
	expect(pane.hasMouseCapture).toBe(true);
	pane.routeMouse({ ...press, button: 32, motion: true, leftClick: false }, initial.rows - 6, 40);
	pane.routeMouse({ ...press, release: true, leftClick: false }, initial.rows - 6, 40);
	expect(pane.hasMouseCapture).toBe(false);
	expect(pane.layout(100, 52)).toEqual({ rows: initial.rows - 6, divider: true });
});
