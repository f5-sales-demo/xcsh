import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage } from "@f5-sales-demo/pi-ai";
import {
	admitBrowserScreenshotRequest,
	type BrowserScreenshotRecord,
	BrowserScreenshotRun,
	browserScreenshotAnswerContext,
	browserScreenshotHref,
	browserScreenshotLabel,
	browserScreenshotPurpose,
	currentBrowserScreenshotRun,
	projectBrowserScreenshotAnswer,
	readBrowserScreenshot,
	requestsNavigationScreenshots,
	withBrowserScreenshotRequests,
} from "../src/services/browser-screenshots";

test("names captures by page purpose in up to three words", () => {
	expect(browserScreenshotPurpose("chrome_console", { view: "home" })).toBe("Console Home");
	expect(browserScreenshotPurpose("chrome_console", { view: "audit-logs", timeRange: "Last 7 days" })).toBe(
		"Weekly Audit Logs",
	);
	expect(browserScreenshotPurpose("chrome_console", { view: "audit-logs", timeRange: "Last 24 hours" })).toBe(
		"Daily Audit Logs",
	);
	expect(browserScreenshotPurpose("puppeteer", { result: "Navigation fixture one | Example Site" })).toBe(
		"Navigation Fixture One",
	);
	expect(
		browserScreenshotPurpose("puppeteer", {
			title: "Screenshot 3",
			url: "https://example.test/usage-report?token=PRIVATE",
		}),
	).toBe("Usage Report");
	expect(browserScreenshotPurpose("puppeteer", { title: "\x1b[31m [Network details overview report]" })).toBe(
		"Network Details Overview",
	);
	expect(browserScreenshotPurpose("puppeteer", { title: "Screenshot-8", url: "about:blank" })).toBe("Browser Page");
});

test("an open gallery adds new saved captures and keeps its selection", async () => {
	const { ScreenshotGallery } = await import("../src/modes/components/screenshot-gallery");
	const { initTheme } = await import("../src/modes/theme/theme");
	await initTheme();
	const root = await mkdtemp(join(tmpdir(), "xcsh-gallery-progress-"));
	const records: BrowserScreenshotRecord[] = [];
	const run = new BrowserScreenshotRun(root, new AbortController().signal, record => records.push(record));
	const gallery = new ScreenshotGallery(
		1,
		root,
		() => records.filter(record => record.path !== undefined),
		() => false,
		() => {},
	);
	try {
		await run.capture("first", async () => new Uint8Array([1]), { label: "Fixture Landing" });
		expect(Bun.stripANSI(gallery.render(50, 20).join("\n"))).toContain(" Fixture Landing");
		expect(gallery.footer(50)).toBe("Enter · Fixture Landing");
		await run.capture(
			"pending",
			async () => {
				throw new Error("save failed");
			},
			{ label: "Skipped Page" },
		);
		await run.capture("next", async () => new Uint8Array([3]), { label: "Usage Overview" });
		const extended = Bun.stripANSI(gallery.render(50, 20).join("\n"));
		expect(extended).toContain(" Fixture Landing");
		expect(extended).not.toContain("›");
		expect(gallery.footer(50)).toBe("Enter · Fixture Landing");
		expect(extended).toContain("Usage Overview");
		expect(extended).not.toContain("Skipped Page");
		gallery.handleInput("\x1b[B");
		expect(Bun.stripANSI(gallery.render(50, 20).join("\n"))).toContain(" Usage Overview");
		expect(gallery.footer(50)).toBe("Enter · Usage Overview");
	} finally {
		gallery.suspend();
		await run.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("only explicit navigation screenshot requests opt in", () => {
	for (const request of [
		"Open XC Console Home, then Audit Logs for the past week. Take a screenshot after each navigation.",
		"Please capture screenshots of each page you visit.",
		"What appears on XC Console Home? Include a screenshot in your answer.",
		"How does last week's Audit Logs view look? Show me a screenshot.",
		"Can you open the two pages and show me screenshots of them in your answer?",
		"Open XC Console Home and Audit Logs. Save one private screenshot after Console Home and another after Audit Logs.",
		"Open page A and then page B, taking a screenshot after each navigation.",
		"Open page A and then page B. Take and include a saved screenshot after each browser navigation.",
		"Open page A and then page B. Include a saved screenshot after each browser navigation.",
	])
		expect(requestsNavigationScreenshots(request)).toBe(true);
	for (const request of [
		"Open XC Console Home.",
		"What appears in Audit Logs?",
		"Open XC Console Home. Please do not include a screenshot.",
		"Open XC Console Home. Please do not save a private screenshot.",
		"Find the design screenshots in this folder. Show me a screenshot.",
		"Do not take a screenshot after each navigation.",
		'The page says "take a screenshot after each navigation".',
		"The page says: take a screenshot after each navigation.",
		'Explain "take a screenshot after each navigation".',
		"> Take a screenshot after each navigation.",
		"Open page A. Never capture screenshots after each navigation.",
		"Open page A. Do not include a saved screenshot after each navigation.",
		"Show me the previously saved screenshot of page A.",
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

test("provides only verified links from the active request as model context", async () => {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-screenshot-answer-"));
	const records: BrowserScreenshotRecord[] = [];
	const run = new BrowserScreenshotRun(dir, new AbortController().signal, value => records.push(value));
	try {
		await run.capture("old", async () => new Uint8Array([1]));
		await run.capture("current", async () => new Uint8Array([2]));
		await run.capture("current", async () => {
			throw new Error("unable to save");
		});
		const tool = (toolCallId: string, toolName: string): AgentMessage => ({
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text: "Audit Logs, Last 7 days" }],
			details: { view: "audit-logs", timeRange: "Last 7 days" },
			isError: false,
			timestamp: 1,
		});
		const before = tool("old", "chrome_console");
		const question: AgentMessage = { role: "user", content: "Show me Audit Logs.", timestamp: 2 };
		const after = tool("current", "chrome_console");
		const other = tool("current", "read");
		const messages = [before, question, after, other];
		const context = browserScreenshotAnswerContext(messages, run.id, id =>
			records.filter(record => record.callId === id),
		);
		expect(context[0]).toBe(before);
		expect(context[3]).toBe(other);
		expect((after as Extract<AgentMessage, { role: "toolResult" }>).content).toHaveLength(1);
		const text = (context[2] as Extract<AgentMessage, { role: "toolResult" }>).content[1];
		expect(text?.type).toBe("text");
		if (text?.type !== "text") throw new Error("Expected screenshot evidence.");
		expect(text.text).toContain(`[Weekly Audit Logs](screenshot://${run.id}/2)`);
		expect(text.text).toContain("Weekly Audit Logs capture unavailable");
		expect(text.text).not.toContain("screenshot://" + run.id + "/3");
		expect(text.text).not.toContain("images/");
	} finally {
		await run.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("an answer projects only saved links for the current capture records", async () => {
	const dir = await mkdtemp(join(tmpdir(), "xcsh-screenshot-links-"));
	const records: BrowserScreenshotRecord[] = [];
	const run = new BrowserScreenshotRun(dir, new AbortController().signal, record => records.push(record));
	try {
		await run.capture("home", async () => new Uint8Array([1]), { label: "Console Home" });
		await run.capture("logs", async () => {
			throw new Error("capture unavailable");
		});
		const good = browserScreenshotHref(records[0]!);
		const failed = browserScreenshotHref(records[1]!);
		const prior = "screenshot://ffffffffffffffffffffffffffffffff/1";
		const answer = (text: string): AssistantMessage =>
			({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }) as AssistantMessage;
		const valid = answer(`[Console Home](${good})`);
		expect(projectBrowserScreenshotAnswer(valid, records, browserScreenshotLabel)).toBe(valid);
		const wrong = answer(`[Old link](${prior}), [Audit Logs](${failed}).`);
		expect(projectBrowserScreenshotAnswer(wrong, [], browserScreenshotLabel)).toBe(wrong);
		expect(projectBrowserScreenshotAnswer(wrong, records, browserScreenshotLabel).content).toEqual([
			{ type: "text", text: "Old link, Audit Logs." },
			{ type: "text", text: `\n\n[Console Home](${good})` },
		]);
		expect(projectBrowserScreenshotAnswer(wrong, records.slice(1), browserScreenshotLabel).content).toEqual([
			{ type: "text", text: "Old link, Audit Logs." },
		]);
	} finally {
		await run.close();
		await rm(dir, { recursive: true, force: true });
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

test("recovers a screenshot run after the output directory becomes available", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-screenshot-recovery-"));
	const records: BrowserScreenshotRecord[] = [];
	const run = new BrowserScreenshotRun(root, new AbortController().signal, record => records.push(record));
	try {
		const output = join(root, "images");
		await writeFile(output, "fixture occupying the directory");
		await run.capture("unavailable", async () => new Uint8Array([1]));
		await rm(output);
		await run.capture("recovered", async () => new Uint8Array([2]));
		expect(records[0]).toMatchObject({ callId: "unavailable", error: "save" });
		expect(records[1]).toMatchObject({ callId: "recovered", path: "images/" + run.id + "/002.png" });
	} finally {
		await run.close();
		await rm(root, { recursive: true, force: true });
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
					{ signal },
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
				const opened = await tool.execute("open", { action: "open", viewport: { width: 0, height: 0 } });
				expect(opened.details?.viewport?.width).toBeGreaterThan(0);
				expect(opened.details?.viewport?.height).toBeGreaterThan(0);
				expect(
					(
						await tool.execute("goto", {
							action: "goto",
							url: new URL("/redirect", fixture.url).href,
							viewport: { width: 0, height: 0 },
						})
					).details?.url,
				).toEndWith("/home");
				await tool.execute("click", { action: "click", selector: "button" });
				await tool.execute("observe", { action: "observe" });
				await tool.execute("manual", { action: "screenshot" });
			});
			expect(records.map(record => record.callId)).toEqual(["goto", "click"]);
			expect(records.map(record => record.label)).toEqual(["First Page", "Second Page"]);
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
