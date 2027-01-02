import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import type { AssistantMessage } from "@f5-sales-demo/pi-ai";
import { readBoundedFile } from "../utils/bounded-file";

export const BROWSER_SCREENSHOT_ENTRY = "browser_screenshot";
const PNG_LIMIT = 8 * 1024 * 1024;
const runPattern = "[a-f0-9]{32}";
const runIdPattern = new RegExp("^" + runPattern + "$");
const screenshotHrefPattern = new RegExp("^screenshot://(" + runPattern + ")/([1-9]\\d*)$");

export type BrowserScreenshotRecord = {
	callId: string;
	runId: string;
	order: number;
	label?: string;
} & ({ path: string; project: string; digest: string; error?: never } | { error: "save" | "settle"; path?: never });

type SavedScreenshot = Extract<BrowserScreenshotRecord, { path: string }>;

const screenshotPath = (id: string, order: number) => "images/" + id + "/" + String(order).padStart(3, "0") + ".png";
const digestOf = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export function browserScreenshotRecord(value: unknown): BrowserScreenshotRecord | undefined {
	if (!value || typeof value !== "object") return;
	const record = value as BrowserScreenshotRecord;
	if (
		typeof record.callId !== "string" ||
		typeof record.runId !== "string" ||
		!runIdPattern.test(record.runId) ||
		!Number.isSafeInteger(record.order) ||
		record.order < 1
	)
		return;
	if (record.error === "save" || record.error === "settle") return record;
	if (
		record.path === screenshotPath(record.runId, record.order) &&
		typeof record.project === "string" &&
		typeof record.digest === "string" &&
		/^[a-f0-9]{64}$/.test(record.digest)
	)
		return record;
}

function normalizeCaptureLabel(value: unknown, maxWords?: number): string | undefined {
	if (typeof value !== "string") return;
	const words = (
		Bun.stripANSI(value)
			.slice(0, 512)
			.match(/[\p{L}\p{M}\p{N}]+(?:[’'-][\p{L}\p{M}\p{N}]+)*/gu) ?? []
	)
		.filter(word => word.length <= 32 && !/^(?:screen-?shots?|captures?)(?:-?\d+)?$/i.test(word))
		.slice(0, maxWords);
	if (!words.some(word => /\p{L}/u.test(word))) return;
	return words.map(word => word.replace(/^\p{L}/u, letter => letter.toUpperCase())).join(" ");
}

function capturePageTitle(value: unknown): string | undefined {
	if (typeof value !== "string" || /^[a-z][a-z\d+.-]*:\/\//i.test(value.trim())) return;
	for (const part of value.split(/\s*\|\s*|\s+[-–—]\s+/)) {
		const label = normalizeCaptureLabel(part, 3);
		if (label) return label;
	}
}

function capturePathLabel(value: unknown): string | undefined {
	if (typeof value !== "string" || !URL.canParse(value)) return;
	const url = new URL(value);
	if (url.protocol !== "http:" && url.protocol !== "https:") return;
	try {
		const segment = decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) ?? "");
		if (!/^[\p{L}][\p{L}\p{M}\p{N}_ -]{0,63}(?:\.[a-z\d]{1,8})?$/iu.test(segment)) return;
		return normalizeCaptureLabel(segment.replace(/\.[a-z\d]{1,8}$/i, "").replace(/[_-]/g, " "), 3);
	} catch {
		return;
	}
}

export function browserScreenshotPurpose(toolName?: string, details?: unknown): string {
	const page = details as
		| {
				view?: unknown;
				title?: unknown;
				result?: unknown;
				url?: unknown;
				headings?: unknown;
				timeRange?: unknown;
		  }
		| undefined;
	if (toolName === "chrome_console") {
		if (page?.view === "home") return "Console Home";
		if (page?.view === "audit-logs") {
			if (typeof page.timeRange === "string") {
				if (/\b7 days\b/i.test(page.timeRange)) return "Weekly Audit Logs";
				if (/\b24 hours\b/i.test(page.timeRange)) return "Daily Audit Logs";
			}
			return "Audit Logs";
		}
		const heading = Array.isArray(page?.headings) ? page.headings[0] : undefined;
		return capturePageTitle(heading) ?? capturePageTitle(page?.title) ?? "Console Page";
	}
	const heading = Array.isArray(page?.headings) ? page.headings[0] : undefined;
	return (
		capturePageTitle(heading) ??
		capturePageTitle(page?.title) ??
		capturePageTitle(page?.result) ??
		capturePathLabel(page?.url) ??
		"Browser Page"
	);
}

export function browserScreenshotLabel(record: BrowserScreenshotRecord, toolName?: string, details?: unknown): string {
	return normalizeCaptureLabel(record.label) ?? browserScreenshotPurpose(toolName, details);
}

export function browserScreenshotHref(record: BrowserScreenshotRecord): string {
	return "screenshot://" + record.runId + "/" + record.order;
}

export function parseBrowserScreenshotHref(href: string): { runId: string; order: number } | undefined {
	const match = screenshotHrefPattern.exec(href);
	if (match && Number.isSafeInteger(Number(match[2]))) return { runId: match[1]!, order: Number(match[2]) };
}

/** Project saved evidence into completed answer text without modifying the provider reply. */
export function projectBrowserScreenshotAnswer(
	message: AssistantMessage,
	records: readonly BrowserScreenshotRecord[],
	caption: (record: BrowserScreenshotRecord) => string,
): AssistantMessage {
	if (message.stopReason !== "stop" || records.length === 0) return message;

	const links = new Map(
		records.filter(record => record.path !== undefined).map(record => [browserScreenshotHref(record), record]),
	);
	const unlinked = new Set(links.keys());
	let changed = false;
	const content = message.content.map(block => {
		if (block.type !== "text" || block.phase === "commentary") return block;
		const text = block.text.replace(/\[([^\]\n]+)\]\((screenshot:[^\s)]+)\)/g, (link, label, href) => {
			if (links.has(href)) {
				unlinked.delete(href);
				return link;
			}
			return label;
		});
		if (text === block.text) return block;
		changed = true;
		return { ...block, text };
	});
	if (unlinked.size > 0) {
		const evidence = [...unlinked].map(href => `[${caption(links.get(href)!)}](${href})`);
		content.push({ type: "text", text: `\n\n${evidence.join(" · ")}` });
		changed = true;
	}
	return changed ? { ...message, content } : message;
}

export function requestsNavigationScreenshots(text: string): boolean {
	const visible = text
		.replace(/^[ \t]*>.*$/gm, " ")
		.replace(/^[ \t]*(?:\x60{3,}|~{3,})[\s\S]*?(?:\n[ \t]*(?:\x60{3,}|~{3,})[ \t]*(?=\n|$)|$)/gm, " ")
		.replace(/\x60+[\s\S]*?(?:\x60+|$)|"[^"]*(?:"|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|(?<!\w)'[^']*'(?!\w)/g, " ");
	const request =
		/(?:^|[.!?;\n]\s*|\b(?:and|then)\s+|,\s+)(?:(?:please|also|now|can you|could you|would you|i want you to)\s+)*(?:take|taking|capture|capturing|save|saving|include|including)\s+(?:(?:a|one|the)\s+)?(?:saved\s+)?screenshots?\s+(?:(?:after|for|on|of)\s+(?:each|every)\s+(?:(?:completed|new|browser)\s+)?(?:navigation|page(?:\s+you\s+(?:visit|open))?|route(?:\s+change)?)|as\s+you\s+navigate)\b/i;
	const asksForScreenshot =
		/(?:^|\b(?:and|then)\s+|[,–—]\s+)(?:(?:please|also|can you|could you|would you)\s+)*(?:include|take|capture|save|provide|attach|show(?: me)?)\s+(?:(?:a|the|one|some)\s+)?(?:(?:private|local|saved)\s+)?screenshots?\b/i;
	const hasBrowserTarget =
		/\b(?:chrome|browser|xc console|f5 distributed cloud console|audit logs?|pages?|website|navigate|visit|https?:\/\/)\b/i.test(
			visible,
		);
	// A negated or reported instruction must not become an imperative when split at "and" or "then".
	const clauses = visible.split(/(?:[!?;]|\.(?=\s|$)|\n)+/);
	return clauses.some(
		clause =>
			!/(\b(?:do not|don['’]t|never|avoid|without|instead of|should not|must not|no need|skip)\b|\b(?:says?|said|reads?|mentions?|quote|example|instructions?)\s*[:,])/i.test(
				clause,
			) &&
			(request.test(clause.trim()) || (hasBrowserTarget && asksForScreenshot.test(clause.trim()))),
	);
}

/** Expose only committed receipts to the answer model. The tool result and journal retain their original content. */
export function browserScreenshotAnswerContext(
	messages: AgentMessage[],
	runId: string,
	read: (callId: string) => readonly BrowserScreenshotRecord[],
): AgentMessage[] {
	const user = messages.findLastIndex(message => message.role === "user");
	return messages.map((message, index) => {
		if (
			index <= user ||
			message.role !== "toolResult" ||
			(message.toolName !== "puppeteer" && message.toolName !== "chrome_console")
		)
			return message;
		const captures = read(message.toolCallId).filter(record => record.runId === runId);
		if (!captures.length) return message;
		const evidence = captures.map(record => {
			const label = browserScreenshotLabel(record, message.toolName, message.details);
			return record.path !== undefined
				? `[${label}](${browserScreenshotHref(record)})`
				: `${label} capture unavailable`;
		});
		return {
			...message,
			content: [
				...message.content,
				{
					type: "text",
					text: `Screenshot evidence recorded by xcsh for this tool call: ${evidence.join("; ")}. Cite the saved Markdown links inline in the sentences that explain what the navigation showed or which page supports the answer. Use the tool result to answer and describe only what it supports.`,
				},
			],
		};
	});
}

async function requireDirectory(directory: string): Promise<void> {
	const stat = await lstat(directory);
	if (!stat.isDirectory() || (await realpath(directory)) !== directory) {
		throw new Error("Screenshot directory is outside the project.");
	}
}

export async function readBrowserScreenshot(cwd: string, record: SavedScreenshot): Promise<Buffer> {
	if (browserScreenshotRecord(record)?.path === undefined) throw new Error("Invalid screenshot record.");
	const project = await realpath(cwd);
	if (digestOf(project) !== record.project) throw new Error("Screenshot belongs to a different project.");
	const dir = join(project, "images", record.runId);
	await requireDirectory(dir);
	const file = join(project, record.path);
	const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const stat = await handle.stat();
		const current = await lstat(file);
		await requireDirectory(dir);
		if (!stat.isFile() || stat.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino)
			throw new Error("Screenshot is unavailable.");
		const bytes = await readBoundedFile(handle, stat.size, PNG_LIMIT);
		if (digestOf(bytes) !== record.digest) throw new Error("Screenshot contents changed.");
		return bytes;
	} finally {
		await handle.close();
	}
}

export class BrowserScreenshotRun {
	readonly id = randomUUID().replaceAll("-", "");
	readonly signal: AbortSignal;
	#controller = new AbortController();
	#order = 0;
	#folder?: Promise<string>;
	#queue = Promise.resolve();
	#cleanup = new Set<() => Promise<void>>();
	#closing?: Promise<void>;

	constructor(
		readonly cwd: string,
		contextSignal: AbortSignal,
		private readonly publish: (record: BrowserScreenshotRecord) => void,
	) {
		this.signal = AbortSignal.any([contextSignal, this.#controller.signal]);
		this.signal.addEventListener("abort", () => void this.close(), { once: true });
	}

	own(close: () => Promise<void>): void {
		this.signal.throwIfAborted();
		this.#cleanup.add(close);
	}

	/** Calls on the same request share one capture order and cannot navigate while a capture is saving. */
	execute<T>(signal: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const active = signal ? AbortSignal.any([signal, this.signal]) : this.signal;
		const revoke = () => void this.close();
		const operation = this.#queue.then(async () => {
			active.throwIfAborted();
			signal?.addEventListener("abort", revoke, { once: true });
			try {
				return await action(active);
			} finally {
				signal?.removeEventListener("abort", revoke);
			}
		});
		this.#queue = operation.then(
			() => {},
			() => {},
		);
		return operation;
	}

	async #createFolder(): Promise<string> {
		const project = await realpath(this.cwd);
		const images = join(project, "images");
		await mkdir(images, { mode: 0o700 }).catch(error => {
			if (error.code !== "EEXIST") throw error;
		});
		await requireDirectory(images);
		await mkdir(join(images, this.id), { mode: 0o700 });
		return project;
	}

	async capture(
		callId: string,
		getPixels: () => Promise<Uint8Array>,
		options: { signal?: AbortSignal; error?: "save" | "settle"; label?: string | (() => string) } = {},
	): Promise<void> {
		const { signal = this.signal, error = "save" } = options;
		signal.throwIfAborted();
		const order = ++this.#order;
		const record = () => {
			const label = normalizeCaptureLabel(typeof options.label === "function" ? options.label() : options.label);
			return { callId, runId: this.id, order, ...(label && { label }) };
		};
		const path = screenshotPath(this.id, order);
		let created: { file: string; dir: string } | undefined;
		try {
			const bytes = await getPixels();
			signal.throwIfAborted();
			if (bytes.length === 0 || bytes.length > PNG_LIMIT) throw new Error("Invalid screenshot size.");
			this.#folder ??= this.#createFolder().catch(error => {
				this.#folder = undefined;
				throw error;
			});
			const project = await this.#folder;
			const dir = join(project, "images", this.id);
			const file = join(project, path);
			await requireDirectory(dir);
			signal.throwIfAborted();
			const handle = await open(file, "wx", 0o600);
			created = { file, dir };
			try {
				await handle.writeFile(bytes);
			} finally {
				await handle.close();
			}
			await requireDirectory(dir);
			signal.throwIfAborted();
			this.publish({ ...record(), path, project: digestOf(project), digest: digestOf(bytes) });
		} catch {
			if (created) {
				const { file, dir } = created;
				await requireDirectory(dir)
					.then(() => unlink(file))
					.catch(() => {});
			}
			signal.throwIfAborted();
			this.publish({ ...record(), error });
		}
	}

	close(): Promise<void> {
		if (!this.#closing) {
			const close = [...this.#cleanup];
			this.#cleanup.clear();
			this.#closing = Promise.allSettled(close.map(fn => Promise.resolve().then(fn))).then(() => {});
			this.#controller.abort();
		}
		return this.#closing;
	}
}

interface RequestScope {
	owner: object;
	run?: BrowserScreenshotRun;
	closing: Promise<void>[];
	closed?: boolean;
}
const requests = new AsyncLocalStorage<RequestScope>();

export function currentBrowserScreenshotRun(): BrowserScreenshotRun | undefined {
	return requests.getStore()?.run;
}

export async function withBrowserScreenshotRequests<T>(owner: object, action: () => Promise<T>): Promise<T> {
	const active = requests.getStore();
	if (active?.owner === owner && !active.closed) return action();
	const scope: RequestScope = { owner, closing: [] };
	try {
		return await requests.run(scope, action);
	} finally {
		scope.closed = true;
		await Promise.all([scope.run?.close(), ...scope.closing]);
	}
}

export function admitBrowserScreenshotRequest(owner: object, create?: () => BrowserScreenshotRun): void {
	const scope = requests.getStore();
	if (scope?.owner !== owner || scope.closed) return;
	if (scope.run) scope.closing.push(scope.run.close());
	scope.run = create?.();
}

interface NavigationPage {
	waitForNetworkIdle(options: { idleTime: number; timeout: number; signal: AbortSignal }): Promise<void>;
	waitForFunction(
		pageFunction: () => boolean,
		options: { timeout: number; signal: AbortSignal },
	): Promise<{ dispose(): Promise<void> }>;
	screenshot(options: { type: "png" }): Promise<Uint8Array>;
}

export async function settledViewport(page: NavigationPage, signal: AbortSignal): Promise<Uint8Array> {
	await page.waitForNetworkIdle({ idleTime: 350, timeout: 3500, signal }).catch(() => {});
	signal.throwIfAborted();
	const ready = await page.waitForFunction(
		() => (globalThis as unknown as { document: { readyState: string } }).document.readyState !== "loading",
		{
			timeout: 3000,
			signal,
		},
	);
	await ready.dispose();
	// Leave time for a same-document route to paint after its network activity.
	await delay(100, undefined, { signal });
	const bytes = await page.screenshot({ type: "png" });
	signal.throwIfAborted();
	return bytes;
}
