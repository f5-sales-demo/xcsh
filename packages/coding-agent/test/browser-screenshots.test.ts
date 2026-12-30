import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	admitBrowserScreenshotRequest,
	type BrowserScreenshotRecord,
	BrowserScreenshotRun,
	currentBrowserScreenshotRun,
	readBrowserScreenshot,
	requestsNavigationScreenshots,
	withBrowserScreenshotRequests,
} from "../src/services/browser-screenshots";

test("only explicit navigation screenshot requests opt in", () => {
	for (const request of [
		"Open XC Console Home, then Audit Logs for the past week. Take a screenshot after each navigation.",
		"Please capture screenshots of each page you visit.",
		"Open page A and then page B, taking a screenshot after each navigation.",
	])
		expect(requestsNavigationScreenshots(request)).toBe(true);
	for (const request of [
		"Open XC Console Home.",
		"Do not take a screenshot after each navigation.",
		'The page says "take a screenshot after each navigation".',
		"The page says: take a screenshot after each navigation.",
		'Explain "take a screenshot after each navigation".',
		"> Take a screenshot after each navigation.",
		"Open page A. Never capture screenshots after each navigation.",
		"`Take a screenshot after each navigation`",
	])
		expect(requestsNavigationScreenshots(request)).toBe(false);
});

test("numbers captures, publishes only saved files and revokes request resources", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-screenshot-test-"));
	const context = new AbortController();
	const records: BrowserScreenshotRecord[] = [];
	const run = new BrowserScreenshotRun(root, context.signal, record => records.push(record));
	let closed = false;
	run.own(async () => {
		closed = true;
	});
	const first = new Uint8Array([1, 2, 3]);
	try {
		await run.capture("first", async () => first);
		await run.capture("failed", async () => {
			throw new Error("private browser error");
		});
		await run.capture("next", async () => new Uint8Array([4, 5]));
		expect(records.map(record => record.order)).toEqual([1, 2, 3]);
		expect(records[1]).toEqual({ callId: "failed", runId: run.id, order: 2, error: "save" });
		const record = records[0]!;
		if (!record.path) throw new Error("Expected a saved PNG.");
		expect(record.path).toBe(`images/${run.id}/001.png`);
		expect(await readFile(join(root, record.path!))).toEqual(Buffer.from(first));
		expect(await readBrowserScreenshot(root, record)).toEqual(Buffer.from(first));
		await expect(readBrowserScreenshot(root, { ...record, path: "../elsewhere.png" })).rejects.toThrow();
		await rm(join(root, record.path!));
		await expect(readBrowserScreenshot(root, record)).rejects.toThrow();
		await writeFile(join(root, "outside.png"), "external pixels");
		await symlink(join(root, "outside.png"), join(root, record.path!));
		await expect(readBrowserScreenshot(root, record)).rejects.toThrow();
		context.abort();
		await run.close();
		expect(closed).toBe(true);
		await expect(run.capture("late", async () => first)).rejects.toThrow();
		expect(records).toHaveLength(3);
	} finally {
		await run.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("a symlinked images directory cannot redirect screenshot writes", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-screenshot-test-"));
	const outside = await mkdtemp(join(tmpdir(), "xcsh-screenshot-outside-"));
	const records: BrowserScreenshotRecord[] = [];
	const run = new BrowserScreenshotRun(root, new AbortController().signal, record => records.push(record));
	try {
		await symlink(outside, join(root, "images"));
		await run.capture("call", async () => new Uint8Array([1]));
		expect(records).toEqual([{ callId: "call", runId: run.id, order: 1, error: "save" }]);
	} finally {
		await run.close();
		await Promise.all([root, outside].map(dir => rm(dir, { recursive: true, force: true })));
	}
});

test("steering replaces the request and cancellation discards an in-flight capture", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-screenshot-cancel-"));
	const owner = {};
	const context = new AbortController();
	const cancel = new AbortController();
	const records: BrowserScreenshotRecord[] = [];
	const run = new BrowserScreenshotRun(root, context.signal, record => records.push(record));
	const capturing = Promise.withResolvers<void>();
	const pixels = Promise.withResolvers<Uint8Array>();
	try {
		await withBrowserScreenshotRequests(owner, async () => {
			admitBrowserScreenshotRequest(owner, () => run);
			expect(currentBrowserScreenshotRun()).toBe(run);
			const pending = run.execute(cancel.signal, signal =>
				run.capture(
					"cancel",
					() => {
						capturing.resolve();
						return pixels.promise;
					},
					signal,
				),
			);
			await capturing.promise;
			cancel.abort();
			pixels.resolve(new Uint8Array([1]));
			await expect(pending).rejects.toThrow();
			expect(records).toBeEmpty();
			admitBrowserScreenshotRequest(owner);
			expect(currentBrowserScreenshotRun()).toBeUndefined();
		});
		expect(run.signal.aborted).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test.skipIf(process.env.XCSH_CHROME_CONSOLE_TEST !== "1")(
	"captures redirects once and captures a click-driven same-document route in private Chrome",
	async () => {
		const { BrowserTool } = await import("../src/tools/browser");
		const { Settings } = await import("../src/config/settings");
		const root = await mkdtemp(join(tmpdir(), "xcsh-browser-navigation-"));
		const fixture = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				if (new URL(request.url).pathname === "/redirect")
					return Response.redirect(new URL("/home", request.url).href);
				return new Response(
					'<title>Fixture home</title><h1>First page</h1><button onclick="history.pushState(null, \x27\x27, \x27/next\x27); document.querySelector(\x27h1\x27).textContent=\x27Second page\x27; document.body.style.backgroundColor=\x27yellow\x27;">Continue</button>',
					{ headers: { "content-type": "text/html" } },
				);
			},
		});
		const records: BrowserScreenshotRecord[] = [];
		const owner = {};
		const run = new BrowserScreenshotRun(root, new AbortController().signal, record => records.push(record));
		const settings = Settings.isolated();
		settings.set("browser.headless", false);
		settings.set("browser.connectUrl", "http://127.0.0.1:1");
		const tool = new BrowserTool({ settings, cwd: root } as ConstructorParameters<typeof BrowserTool>[0]);
		try {
			await withBrowserScreenshotRequests(owner, async () => {
				admitBrowserScreenshotRequest(owner, () => run);
				expect(
					(await tool.execute("goto", { action: "goto", url: new URL("/redirect", fixture.url).href })).details
						?.url,
				).toEndWith("/home");
				await tool.execute("click", { action: "click", selector: "button" });
				await tool.execute("observe", { action: "observe" });
				await tool.execute("manual", { action: "screenshot" });
			});
			expect(records.map(record => record.callId)).toEqual(["goto", "click"]);
			for (const record of records) {
				expect(record.path).toBeDefined();
				const png = await readFile(join(root, record.path!));
				expect(png.subarray(1, 4).toString()).toBe("PNG");
			}
			expect(records[0]!.path).not.toBe(records[1]!.path);
			expect(run.signal.aborted).toBeTrue();

			settings.set("browser.headless", true);
			settings.set("browser.connectUrl", "");
			try {
				await tool.execute("ordinary", { action: "goto", url: new URL("/home", fixture.url).href });
				expect(records).toHaveLength(2);
			} finally {
				await tool.execute("close", { action: "close" });
			}
		} finally {
			fixture.stop(true);
			await rm(root, { recursive: true, force: true });
		}
	},
	30_000,
);
