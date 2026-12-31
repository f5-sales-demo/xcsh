import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageProtocol, TERMINAL } from "@f5-sales-demo/pi-tui";
import { Resvg } from "@resvg/resvg-wasm";
import { CommandCenter } from "../src/modes/components/command-center";
import { ProjectDocsPane } from "../src/modes/components/project-docs-pane";
import { getDocsSurface, getThemeByName, initTheme, setThemeInstance } from "../src/modes/theme/theme";
import { DocsDocuments, docsMarkdown } from "../src/project-docs/documents";
import { chooseDocsImageBackdrop, contrastRatio, luminance } from "../src/project-docs/image-backdrop";
import { DocsPreview } from "../src/project-docs/preview";
import { docsHomepage, docsIdentity, snapshotDocs } from "../src/project-docs/source";
import { renderSvg } from "../src/utils/svg-convert";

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
		expect(docsHomepage(docs)).toBe("index.mdx");
		const staged = join(root, "staged");
		const hash = await snapshotDocs(docs, staged);
		expect(await snapshotDocs(docs)).toBe(hash);
		expect(await Bun.file(join(staged, "index.md")).text()).toBe("# First");
		expect(await Bun.file(join(staged, "images/logo.svg")).text()).toBe("<svg/>");
		expect(await Bun.file(join(staged, "symlink")).exists()).toBe(false);
		await rm(join(docs, "index.mdx"));
		expect(docsHomepage(docs)).toBe("en/index.mdx");
		await rm(join(docs, "en/index.mdx"));
		expect(docsHomepage(docs)).toBe("index.md");
		await rm(join(docs, "index.md"));
		expect(docsHomepage(docs)).toBe("en/index.md");
	});

	test("switches page, asset and publication as one revision and retires prior origins", async () => {
		let cwd = await temp();
		const docs = join(cwd, "docs");
		let site: string | undefined;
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
				const next = join(root, "site");
				return {
					activate: () => {
						site = next;
					},
					close: async () => {},
				};
			},
		});
		async function revision(mark: string) {
			const active = site!;
			const paths = ["index.html", "images/revision.txt", "llms.txt"];
			for (const path of paths) expect(await Bun.file(join(active, path)).text()).toBe(mark);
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
			expect(await Bun.file(join(site!, "fr/index.html")).exists()).toBe(true);
			const third = site;
			await rm(join(docs, "fr"), { recursive: true });
			await until(() => !!site && site !== third);
			expect(await Bun.file(join(site!, "fr/index.html")).exists()).toBe(false);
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

test("shows a full-width terminal Docs page and follows local links with no site builder", async () => {
	const root = await temp();
	await initTheme(false, "unicode");
	const statuses: string[] = [];
	const pane = new ProjectDocsPane({
		cwd: () => root,
		requestRender: () => {},
		showStatus: text => statuses.push(text),
		focus: active => {
			pane.focused = active;
		},
		openExternal: () => {},
	});
	const page = () => pane.render(76, pane.layout(76, 16).rows).map(line => Bun.stripANSI(line).trimEnd());
	try {
		await Bun.write(
			join(root, "docs/en/index.mdx"),
			"---\ntitle: Project guide\n---\n\n# Project guide\n\n[Next page](/en/topics/)\n",
		);
		await Bun.write(
			join(root, "docs/en/topics/index.md"),
			"# Topics\n\n[Jump down](#verification)\n\n" +
				Array.from({ length: 16 }, (_, index) => `Paragraph ${index}`).join("\n\n") +
				"\n\n## Verification\n\nCheck success.\n",
		);
		expect(await pane.preview.present("en/index.mdx")).toEqual({ state: "published" });
		expect(page()[0]).toBe("Project guide");
		expect(page().filter(line => line === "Project guide")).toHaveLength(1);
		const row = page().findIndex(line => line.includes("Next page"));
		const click = { button: 0, row, col: 2, motion: false, release: false, leftClick: true, wheel: null };
		pane.routeMouse(click, row, 2);
		pane.routeMouse({ ...click, leftClick: false, release: true }, row, 2);
		expect(page()[0]).toBe("Topics");
		pane.handleInput("\t");
		pane.handleInput("\r");
		expect(page().some(line => line.includes("Check success."))).toBe(true);
		pane.handleInput("\x7f");
		expect(page()[0]).toBe("Project guide");
		await Bun.write(join(root, "docs/en/index.mdx"), "# Revised guide\n\n[Next page](/en/topics/)\n");
		await until(() => page()[0] === "Revised guide");
		await Bun.write(join(root, "docs/en/next.mdx"), "---\ntitle: Next page\nsidebar:\n  order: 1\n---\n");
		await until(() => pane.navigation[0]?.path === "en/next.mdx");
		pane.openNavigationPage("en/topics/index.md", false);
		expect(page()[0]).toBe("Topics");
		pane.openNavigationPage(undefined, false);
		expect(page()[0]).toBe("Revised guide");
		const failure = await pane.preview.present("en/missing.mdx");
		expect(failure.state).toBe("failed");
		expect(page()[0]).toBe("Revised guide");
		expect(statuses.some(status => status.includes("missing.mdx"))).toBe(true);
	} finally {
		await pane.preview.dispose();
	}
}, 10_000);

test("lightweight snapshots omit unrelated assets and render static MDX cards and literal examples", async () => {
	const root = await temp();
	const docs = join(root, "docs");
	const snapshot = join(root, "snapshot");
	const fenced = ["~~~mdx", '<LinkCard title="Example" href="/sample/" />', "~~~"].join("\n");
	await Bun.write(
		join(docs, "index.mdx"),
		[
			"---",
			"title: Readable MDX",
			"---",
			"",
			"import { CardGrid, LinkCard } from '@astrojs/starlight/components';",
			"",
			"<CardGrid>",
			'<LinkCard title="Overview" href="/guide/" />',
			"</CardGrid>",
			"",
			fenced,
		].join("\n"),
	);
	await Bun.write(join(docs, "notes.json"), "{}");
	const digest = await snapshotDocs(docs, snapshot, true);
	expect(await Bun.file(join(snapshot, "notes.json")).exists()).toBe(false);
	await Bun.write(join(docs, "notes.json"), "true");
	expect(await snapshotDocs(docs, undefined, true)).toBe(digest);
	const catalog = new DocsDocuments("index.mdx", snapshot);
	expect(catalog.read("index.mdx")).toContain("[Overview](</guide/>)");
	expect(catalog.read("index.mdx")).not.toContain("import {");
	expect(catalog.read("index.mdx")).toContain(fenced);
	expect(catalog.resolve("file:///etc/passwd", "index.mdx")).toBeUndefined();
	expect(catalog.resolve("https://name:secret@example.test", "index.mdx")).toBeUndefined();
});

test("generates the Docs tree from the index, sidebar metadata, and nested pages", async () => {
	const root = await temp();
	const docs = join(root, "docs");
	await Promise.all([
		Bun.write(join(docs, "index.md"), "# Legacy"),
		Bun.write(join(docs, "en/index.mdx"), "---\ntitle: Project home\n---"),
		Bun.write(join(docs, "en/z-last.mdx"), "---\ntitle: First by title\nsidebar:\n  label: Finish\n  order: 20\n---"),
		Bun.write(join(docs, "en/network/index.md"), "---\ntitle: Old network home\n---"),
		Bun.write(
			join(docs, "en/network/index.mdx"),
			"---\ntitle: Networking\nsidebar:\n  label: Network\n  order: 5\n---",
		),
		Bun.write(join(docs, "en/network/b.mdx"), "---\ntitle: Second\nsidebar:\n  order: 2\n---"),
		Bun.write(join(docs, "en/network/a.md"), "---\ntitle: Z guide\nsidebar:\n  order: 1\n---"),
		Bun.write(join(docs, "en/network/hidden.mdx"), "---\ntitle: Internal\nsidebar:\n  hidden: true\n---"),
		Bun.write(join(docs, "en/network/routing/intro.mdx"), "# Intro"),
		Bun.write(join(docs, "en/_drafts/ignore.mdx"), "# Draft"),
		Bun.write(join(docs, "fr/index.mdx"), "---\ntitle: Accueil\n---"),
		Bun.write(join(docs, "fr/guide.mdx"), "---\ntitle: Guide français\n---"),
	]);
	const homepage = docsHomepage(docs);
	expect(homepage).toBe("en/index.mdx");
	const catalog = new DocsDocuments(homepage!, docs);
	const tree = catalog.navigation();
	expect(tree.map(entry => entry.label)).toEqual(["Network", "Finish"]);
	expect(tree[0]?.path).toBe("en/network/index.mdx");
	expect(tree[0]?.children.map(entry => entry.label)).toEqual(["Z guide", "Second", "Routing"]);
	expect(tree[0]?.children[2]?.children[0]?.path).toBe("en/network/routing/intro.mdx");
	expect(catalog.navigation("fr/guide.mdx").map(entry => entry.label)).toEqual(["Guide français"]);
});

test("projects static MDX images, captions, and callouts while preserving code examples", () => {
	const source = [
		"---",
		"title: Rich guide",
		"hero:",
		"  image:",
		'    html: \'<img src="/docs/images/banner.svg" alt="Project banner" />\'',
		"---",
		"",
		"import Diagram from '../images/topology.svg';",
		"import { Image } from 'astro:assets';",
		"",
		":::tip[Routing tip]",
		"Confirm the active connection.",
		":::",
		"",
		"<figure>",
		'<Image src={Diagram} alt="Routing topology" />',
		"<figcaption>Traffic flow</figcaption>",
		"</figure>",
		"",
		'The literal `<img src="/images/example.svg" alt="Example">` stays code.',
		"",
		"~~~mdx",
		'<Image src={Diagram} alt="Literal example" />',
		"~~~",
	].join("\n");
	const body = docsMarkdown(source, "en/guide.mdx");
	expect(body).toContain("![Project banner](</docs/images/banner.svg>)");
	expect(body).toContain("![Routing topology](<../images/topology.svg>)");
	expect(body).toContain("*Traffic flow*");
	expect(body).toContain('`<img src="/images/example.svg" alt="Example">`');
	expect(body).toContain("> **Routing tip**");
	expect(body).toContain('<Image src={Diagram} alt="Literal example" />');
	expect(body).not.toContain("import Diagram");
	expect(docsMarkdown('<img src="plain.png" alt="Plain Markdown image">', "en/plain.md")).toContain(
		"![Plain Markdown image](<plain.png>)",
	);
});

test("paints project-local MDX images in the terminal and uses descriptions without graphics", async () => {
	const root = await temp();
	await initTheme(false, "unicode");
	const terminal = TERMINAL as { imageProtocol: ImageProtocol | null };
	const original = terminal.imageProtocol;
	const pane = new ProjectDocsPane({
		cwd: () => root,
		requestRender: () => {},
		showStatus: () => {},
		focus: () => {},
		openExternal: () => {},
	});
	try {
		await Bun.write(
			join(root, "docs/images/grid.svg"),
			'<svg xmlns="http://www.w3.org/2000/svg" width="480" height="240"><rect width="480" height="240" fill="#2160c2"/></svg>',
		);
		const screenshot = Bun.file(new URL("../../../docs/images/xcsh-ghostty-terminal.png", import.meta.url));
		await Bun.write(join(root, "docs/images/terminal.png"), screenshot);
		const catalog = new DocsDocuments("en/index.mdx", join(root, "docs"));
		const png = await catalog.image("en/index.mdx", "../images/terminal.png", "Terminal screenshot");
		expect(png.mimeType).toBe("image/png");
		expect(png.filename).toBe("Terminal screenshot");
		await expect(catalog.image("en/index.mdx", "https://example.test/grid.png", "")).rejects.toThrow("outside");
		await Bun.write(
			join(root, "docs/en/index.mdx"),
			'# Network\n\n<Image src="/sample/images/grid.svg" alt="Network grid" />\n\n![Remote preview](https://example.test/grid.png)\n',
		);
		terminal.imageProtocol = ImageProtocol.Kitty;
		expect(await pane.preview.present("en/index.mdx")).toEqual({ state: "published" });
		const render = () => pane.render(100, pane.layout(100, 48).rows);
		const payload = () => {
			const line = render().find(line => line.includes("\x1b_G"));
			return line?.split("\x1b\\")[0]?.split(";")[1];
		};
		await until(() => !!payload());
		const originalImage = payload();
		await Bun.write(
			join(root, "docs/images/grid.svg"),
			'<svg xmlns="http://www.w3.org/2000/svg" width="480" height="240"><rect width="480" height="240" fill="#11ab87"/></svg>',
		);
		await until(() => !!payload() && payload() !== originalImage);
		expect(
			render()
				.map(line => Bun.stripANSI(line))
				.join("\n"),
		).toContain("Remote preview");
		terminal.imageProtocol = null;
		pane.invalidate();
		expect(
			render()
				.map(line => Bun.stripANSI(line))
				.join("\n"),
		).toContain("[Image: Network grid]");
	} finally {
		await pane.preview.dispose();
		terminal.imageProtocol = original;
	}
}, 10_000);

test("selects a readable backdrop for unpaired transparent drawings and keeps opaque art intact", () => {
	const shapes = Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 255, 60, 90, 180, 255]);
	expect(chooseDocsImageBackdrop(shapes, "#15191f")).toBe("#faf8f5");
	expect(chooseDocsImageBackdrop(shapes, "#ffffff")).toBe("#ffffff");
	expect(chooseDocsImageBackdrop(shapes.subarray(4), "#15191f")).toBeUndefined();
	const bright = Uint8Array.from([0, 0, 0, 0, 255, 255, 255, 255]);
	expect(chooseDocsImageBackdrop(bright, "#faf8f5")).toBe("#15191f");
});

test("uses the xcsh theme slot for authored image variants", () => {
	const source = [
		"---",
		"title: Theme examples",
		"hero:",
		"  image:",
		"    dark: ../images/banner-dark.png",
		"    light: ../images/banner-light.png",
		"    alt: Banner",
		"---",
		"",
		"import Light from '../images/light.svg';",
		"import Dark from '../images/dark.svg';",
		"",
		'<ThemeImage light={Light} dark={Dark} alt="Network drawing" />',
		'<Image src={Dark} class="light:sl-hidden" alt="Dark example" />',
		'<Image src={Light} class="dark:sl-hidden" alt="Light example" />',
	].join("\n");
	const dark = docsMarkdown(source, "en/guide.mdx", "dark");
	const light = docsMarkdown(source, "en/guide.mdx", "light");
	expect(dark).toContain("banner-dark.png");
	expect(dark).toContain("![Network drawing](<../images/dark.svg>)");
	expect(dark).toContain("Dark example");
	expect(dark).not.toContain("Light example");
	expect(light).toContain("banner-light.png");
	expect(light).toContain("![Network drawing](<../images/light.svg>)");
	expect(light).toContain("Light example");
	expect(light).not.toContain("Dark example");
});

test("keeps Docs text and navigation paired in both themes and terminal palette modes", async () => {
	const root = await temp();
	const pane = new ProjectDocsPane({
		cwd: () => root,
		requestRender() {},
		showStatus() {},
		focus() {},
		openExternal() {},
		showImages: () => false,
	});
	const center = new CommandCenter({
		focus() {},
		requestRender() {},
		docs: {
			available: () => true,
			active: () => true,
			scope: () => root,
			current: () => pane.currentPage,
			navigation: () => pane.navigation,
			open: (path, focus) => pane.openNavigationPage(path, focus),
			close: () => pane.close(),
		},
	});
	const rgb = (parameters: number[]): [number, number, number] => {
		if (parameters[1] === 2) return [parameters[2]!, parameters[3]!, parameters[4]!];
		const index = parameters[2]!;
		expect(index).toBeGreaterThanOrEqual(16);
		if (index >= 232) return [0, 0, 0].map(() => (index - 232) * 10 + 8) as [number, number, number];
		const color = index - 16;
		return [Math.floor(color / 36), Math.floor(color / 6) % 6, color % 6].map(value =>
			value === 0 ? 0 : 55 + value * 40,
		) as [number, number, number];
	};
	const checkColors = (line: string) => {
		let front: number | undefined;
		let back: number | undefined;
		let position = 0;
		const check = (text: string) => {
			if (!text.trim()) return;
			expect(front).toBeDefined();
			expect(back).toBeDefined();
			expect(contrastRatio(front!, back!)).toBeGreaterThanOrEqual(4.5);
		};
		for (const control of line.matchAll(/\x1b\[([0-9;]*)m/gu)) {
			check(line.slice(position, control.index));
			position = control.index! + control[0].length;
			const parts = control[1]!.split(";").map(Number);
			if (parts[0] === 38) front = luminance(...rgb(parts));
			if (parts[0] === 48) back = luminance(...rgb(parts));
		}
		check(line.slice(position));
	};
	try {
		await Bun.write(
			join(root, "docs/en/index.mdx"),
			[
				"---",
				"title: Review Docs",
				"---",
				"",
				"Document text and a [local guide](/en/guide/).",
				"",
				'<Image src="day.png" class="dark:sl-hidden" alt="Light image" />',
				'<Image src="night.png" class="light:sl-hidden" alt="Dark image" />',
				"",
				"> A caption visible on both surfaces.",
				"",
				"~~~typescript",
				'const theme = "light";',
				"~~~",
			].join("\n"),
		);
		await Bun.write(join(root, "docs/en/guide.mdx"), "---\ntitle: Local guide\n---\n\n# Steps\n");
		await initTheme(false, "unicode");
		expect((await pane.preview.present("en/index.mdx")).state).toBe("published");
		center.handleDocsKey("enter");
		for (const name of ["xcsh-dark", "xcsh-light"] as const) {
			for (const mode of ["truecolor", "256color"] as const) {
				for (const symbols of ["unicode", "ascii"] as const) {
					const active = await getThemeByName(name, { mode, symbolPresetOverride: symbols });
					expect(active).toBeDefined();
					setThemeInstance(active!);
					const surface = getDocsSurface(active!);
					for (const [width, height] of [
						[60, 20],
						[80, 24],
						[100, 32],
						[140, 40],
					]) {
						const rows = pane.layout(width!, height!).rows;
						const view = pane.render(width!, rows);
						expect(view).toHaveLength(rows);
						expect(Bun.stripANSI(view[0]!).trim()).toBe("Review Docs");
						const page = view.map(line => Bun.stripANSI(line)).join("\n");
						expect(page).toContain(name === "xcsh-dark" ? "[Image: Dark image]" : "[Image: Light image]");
						expect(page).not.toContain(name === "xcsh-dark" ? "[Image: Light image]" : "[Image: Dark image]");
						const nav = center.render(36, height!);
						expect(nav.map(line => Bun.stripANSI(line)).join("\n")).toContain("Local guide");
						for (const line of [...view, ...nav]) checkColors(line);
						expect(surface.appearance).toBe(name === "xcsh-dark" ? "dark" : "light");
					}
				}
			}
		}
	} finally {
		await pane.preview.dispose();
		await initTheme(false, "unicode");
	}
}, 15_000);

test("mattes SVG and raster transparency using the color actually sent to a 256-color terminal", async () => {
	const root = await temp();
	const svg =
		'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect x="4" y="4" width="8" height="8" fill="#000000"/></svg>';
	await Bun.write(join(root, "ink.svg"), svg);
	const source = Buffer.from(svg).toString("base64");
	await Bun.write(join(root, "ink.png"), await renderSvg(source, 16));
	const catalog = new DocsDocuments("index.md", root);
	const active = (await getThemeByName("xcsh-dark", { mode: "256color" }))!;
	const surface = getDocsSurface(active);
	const background = Bun.color("#faf8f5", "[rgb]")!;
	for (const name of ["ink.svg", "ink.png"]) {
		const image = await catalog.image("index.md", name, name, surface.background);
		const options = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
		const wrapper =
			'<svg xmlns="http://www.w3.org/2000/svg" width="' +
			options.width +
			'" height="' +
			options.height +
			'"><image width="' +
			options.width +
			'" height="' +
			options.height +
			'" href="data:image/png;base64,' +
			image.data +
			'"/></svg>';
		const renderer = new Resvg(wrapper);
		try {
			const output = renderer.render();
			try {
				expect([...output.pixels.subarray(0, 4)]).toEqual([...background, 255]);
				const centerPixel = (options.width * Math.floor(options.height / 2) + Math.floor(options.width / 2)) * 4;
				expect([...output.pixels.subarray(centerPixel, centerPixel + 4)]).toEqual([0, 0, 0, 255]);
			} finally {
				output.free();
			}
		} finally {
			renderer.free();
		}
	}
});
