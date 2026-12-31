import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCellDimensions, ImageProtocol, setCellDimensions, TERMINAL } from "@f5-sales-demo/pi-tui";
import { ProjectDocsPane } from "../src/modes/components/project-docs-pane";
import { initTheme } from "../src/modes/theme/theme";
import { DocsBrowser } from "../src/project-docs/browser";
import { buildDocs } from "../src/project-docs/runtime";
import { docsHomepage, snapshotDocs } from "../src/project-docs/source";

const project = process.env.XCSH_DOCS_TEST_PROJECT;
const enabled = !!project && !!process.env.XCSH_DOCS_RUNTIME;

test.skipIf(!enabled)(
	"builds the pinned demo site and renders it in dark and light Chromium frames",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "xcsh-docs-browser-test-"));
		const input = join(root, "input");
		const signal = AbortSignal.timeout(90_000);
		try {
			await snapshotDocs(join(project!, "docs"), input);
			const revision = { root, input, homepage: docsHomepage(input)! };
			await buildDocs(revision, signal);
			const dark = { width: 1000, height: 600, dark: true };
			const browser = await DocsBrowser.open(revision, signal, dark);
			try {
				expect((await browser.position()).path).toBe("/en/");
				expect(await browser.site.hasRoute("/fr/")).toBe(true);
				const read = async (path: string) =>
					(await fetch(browser.site.origin + path, { headers: browser.site.headers })).text();
				const english = await read("/en/");
				expect(/F5 Distributed Cloud sales demos/i.test(english)).toBe(true);
				expect(english).toContain("/fr/");
				expect(/mega-menu|megaMenu/i.test(english)).toBe(true);
				expect(await read("/images/hero-platform.svg")).toInclude("<svg");
				const index = await read("/llms.txt");
				expect(/F5 Distributed Cloud sales demos/i.test(index)).toBe(true);
				expect(index).toContain("](/llms-full.txt)");
				expect(await read("/llms-full.txt")).toContain("F5 Distributed Cloud");
				const darkFrame = await browser.frame(dark);
				expect(darkFrame.length).toBeGreaterThan(1000);
				expect(await browser.frame({ ...dark, dark: false })).not.toBe(darkFrame);
			} finally {
				await browser.close();
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	95_000,
);

test.skipIf(!enabled)(
	"forwards browser paste and keyboard input and keeps route and scroll across builds",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "xcsh-docs-input-test-"));
		const next = await mkdtemp(join(tmpdir(), "xcsh-docs-input-next-"));
		const size = { width: 900, height: 500, dark: true };
		const signal = AbortSignal.timeout(55_000);
		try {
			await Bun.write(
				join(root, "site/index.html"),
				'<form action="/widget/"><input autofocus name="query"></form>',
			);
			await Bun.write(join(root, "site/widget/index.html"), '<main style="height: 2000px">Widget</main>');
			await Bun.write(join(next, "site/widget/index.html"), '<main style="height: 2000px">New widget</main>');
			const first = await DocsBrowser.open({ root, input: "", homepage: "index.md" }, signal, size);
			try {
				await first.key("\x1b[200~pasted contents\x1b[201~");
				await first.key("\r");
				for (let i = 0; i < 100 && (await first.position()).path === "/"; i++) await Bun.sleep(20);
				expect(await first.position()).toMatchObject({ path: "/widget/", query: "?query=pasted+contents" });
				await first.mouse(
					{ button: 65, col: 3, row: 3, release: false, wheel: 1, motion: false, leftClick: false },
					30,
					30,
				);
				for (let i = 0; i < 100 && !(await first.position()).y; i++) await Bun.sleep(20);
				const position = await first.position();
				expect(position.y).toBeGreaterThan(0);
				const second = await DocsBrowser.open(
					{ root: next, input: "", homepage: "index.md", page: "widget.mdx" },
					signal,
					size,
					first,
				);
				try {
					expect(await second.position()).toEqual(position);
				} finally {
					await second.close();
				}
			} finally {
				await first.close();
			}
		} finally {
			await Promise.all([root, next].map(path => rm(path, { recursive: true, force: true })));
		}
	},
	60_000,
);

test.skipIf(!enabled)(
	"places Chromium at the first cell and fills the Docs panel at large and resized dimensions",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "xcsh-docs-panel-test-"));
		const terminal = TERMINAL as { imageProtocol: ImageProtocol | null };
		const originalProtocol = terminal.imageProtocol;
		const originalCells = getCellDimensions();
		await initTheme(false, "unicode");
		terminal.imageProtocol = ImageProtocol.Kitty;
		setCellDimensions({ widthPx: 12, heightPx: 30 });
		const statuses: string[] = [];
		const pane = new ProjectDocsPane({
			cwd: () => root,
			measuredCells: () => true,
			showStatus: status => statuses.push(status),
			requestRender: () => {},
			focus: () => {},
			openExternal: () => {},
		});
		try {
			await Bun.write(join(root, "docs/en/index.mdx"), "---\ntitle: Panel geometry\n---\n\nPreview fixture.\n");
			const width = 160;
			const { rows } = pane.layout(width, 66);
			expect(rows).toBe(0);
			const publication = pane.preview.present("en/index.mdx");
			const large = pane.layout(width, 66).rows;
			pane.render(width, large);
			expect(await publication).toEqual({ state: "published" });
			const initial = pane.render(width, large);
			expect(initial).toHaveLength(1);
			expect(initial[0]!.slice(0, 70)).toContain(",c=160,r=43,");

			const narrower = pane.layout(110, 46).rows;
			let resized: string[] = [];
			for (let attempts = 0; attempts < 100; attempts++) {
				resized = pane.render(110, narrower);
				if (resized[0]?.startsWith("\x1b_G")) break;
				await Bun.sleep(30);
			}
			expect(resized).toHaveLength(1);
			expect(resized[0]!.slice(0, 70)).toContain(",c=110,r=30,");

			await Bun.write(join(root, "docs/en/invalid.mdx"), "---\ntitle: Invalid fixture\n---\n\n<Unclosed\n");
			expect((await pane.preview.present("en/index.mdx")).state).toBe("failed");
			expect(statuses.some(status => status.includes("Docs build failed"))).toBe(true);
			const retained = pane.render(110, narrower);
			expect(retained).toHaveLength(1);
			expect(retained[0]!.slice(0, 70)).toContain(",c=110,r=30,");
		} finally {
			await pane.preview.dispose();
			terminal.imageProtocol = originalProtocol;
			setCellDimensions(originalCells);
			await rm(root, { recursive: true, force: true });
		}
	},
	30_000,
);
