import { setTimeout as delay } from "node:timers/promises";
import { postmortem } from "@f5-sales-demo/pi-utils";
import type { HTTPResponse, Page } from "puppeteer-core";
import { consoleContext, lookupConsole } from "../../internal-urls/console-links";
import { type BrowserScreenshotRun, browserScreenshotPurpose, settledViewport } from "../browser-screenshots";
import {
	type ContextExecutionSnapshot,
	captureXcshToolExecution,
	consoleContextChangeSignal,
	isUnchangedConsoleExecution,
} from "../context-execution";
import { XCSH_API_TOKEN } from "../xcsh-env";
import { type ConsoleBrowser, type ConsoleDisplay, launchConsoleBrowser } from "./browser";
import { runLoadBalancerWalkthrough } from "./load-balancer-walkthrough";
import { observeConsolePreviewReads } from "./preview-reads";
import { type ConsoleProxy, startConsoleProxy } from "./proxy";
import { AUDIT_LOGS, type ConsoleMode, consolePageLink, HOME } from "./routes";

type ContextSettings = Parameters<typeof captureXcshToolExecution>[0];

export type ChromeConsoleAction =
	| { action: "open"; view?: "home" | "audit-logs"; range?: "24h" | "7d"; display?: ConsoleDisplay }
	| { action: "inspect" }
	| { action: "follow"; link: string }
	| { action: "close" };

export type ChromeConsoleResult = {
	state: "closed" | "open";
	view?: "home" | "audit-logs" | "console";
	title?: string;
	headings?: string[];
	timeRange?: string;
	links?: { id: string; label: string }[];
	warnings?: string[];
};

interface BrowserEvidence {
	title: string;
	headings: string[];
	range?: string;
	links: { label: string; href: string }[];
}

const auditRangeWaitMs = 5000;
type AuditRange = "24 hours" | "7 days";

export async function readChromeConsoleEvidence(
	page: Page,
	signal: AbortSignal,
	expectedAuditRange?: AuditRange,
): Promise<BrowserEvidence> {
	signal.throwIfAborted();
	const cdp = await page.createCDPSession();
	try {
		const { frameTree } = await cdp.send("Page.getFrameTree");
		const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
			frameId: frameTree.frame.id,
			worldName: "xcsh-console-inspection",
		});
		const expression = `(() => {
				const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
				const text = element => element.innerText.trim().slice(0, 512);
				const headings = Array.from(document.querySelectorAll("h1,h2,[role=heading]"))
					.slice(0, 100).filter(visible).slice(0, 12).map(text).filter(Boolean);
				const range = Array.from(document.querySelectorAll("button,[role=button],[role=combobox],[aria-selected=true]"))
					.slice(0, 500).filter(visible).map(text).find(label => /^(?:Last )?(?:24 hours|7 days)$/i.test(label));
				const links = Array.from(document.querySelectorAll("a[href]"))
					.slice(0, 300).filter(visible).map(a => ({ label: text(a), href: a.href }))
					.filter(link => link.label && link.href.length < 2048);
				return { title: document.title.slice(0, 512), headings, range, links };
			})()`;
		const deadline = performance.now() + auditRangeWaitMs;
		for (;;) {
			signal.throwIfAborted();
			const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
				contextId: executionContextId,
				returnByValue: true,
				expression,
			});
			if (exceptionDetails || !result.value) throw new Error("Chrome could not inspect the Console page.");
			const evidence = result.value as BrowserEvidence;
			const range = evidence.range?.replace(/^Last /i, "").toLowerCase();
			const remaining = deadline - performance.now();
			if (!expectedAuditRange || range === expectedAuditRange || remaining <= 0) return evidence;
			await delay(Math.min(100, remaining), undefined, { signal });
		}
	} finally {
		await cdp.detach().catch(() => {});
	}
}

type ConsolePageLabel = "Console Home" | "Audit Logs" | "the Console page";

export async function navigateChromeConsoleDocument(
	page: Page,
	href: string,
	label: ConsolePageLabel,
	signal?: AbortSignal,
	timeout = 20_000,
): Promise<void> {
	const target = new URL(href);
	target.hash = "";
	let documentStatus: number | undefined;
	const observeDocument = (response: HTTPResponse) => {
		const request = response.request();
		if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
		const first = request.redirectChain()[0] ?? request;
		if (first.url().split("#", 1)[0] !== target.href) return;
		// Only the final document response establishes the start of rendering.
		const status = response.status();
		if (status < 300 || status === 304 || status >= 400) documentStatus = status;
	};
	page.on("response", observeDocument);
	try {
		const response = await page.goto(href, { waitUntil: "domcontentloaded", timeout, signal });
		documentStatus = response?.status() ?? documentStatus;
	} catch {
		signal?.throwIfAborted();
		if (documentStatus === undefined) throw new Error(`Chrome did not receive the document for ${label}.`);
		if (documentStatus < 400)
			throw new Error(`Chrome received the document for ${label}, but it did not finish loading.`);
	} finally {
		page.off("response", observeDocument);
	}
	if (documentStatus === 401 || documentStatus === 403) {
		throw new Error(`XC refused ${label}. Check the selected profile and tenant with /login.`);
	}
	if (documentStatus !== undefined && documentStatus >= 400) {
		throw new Error(`XC returned HTTP ${documentStatus} for ${label}.`);
	}
}

const auditRoute = "route-6ba43853a467d42c5a92";

function redact(value: string, token: string): string {
	return value
		.replaceAll(token, "[redacted]")
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.trim()
		.slice(0, 180);
}

interface OpenSession {
	execution: ContextExecutionSnapshot;
	controller: AbortController;
	contextSignal: AbortSignal;
	expires: ReturnType<typeof setTimeout>;
	unsubscribe: () => void;
	proxy?: ConsoleProxy;
	browser?: ConsoleBrowser;
	previewReads?: ReturnType<typeof observeConsolePreviewReads>;
	started?: Promise<void>;
	prefix: string;
	mode: ConsoleMode;
	token: string;
	display?: ConsoleDisplay;
	lastInspection?: { document: string; links: Map<string, string> };
	nextInspection: number;
}

/** Owner is one extension runner and therefore one xcsh session. */
export class ChromeConsoleSession {
	#session?: OpenSession;
	#closing?: Promise<void>;
	#busy = false;

	constructor(
		private readonly settings: ContextSettings,
		private readonly screenshots?: BrowserScreenshotRun,
	) {}

	async execute(action: ChromeConsoleAction, signal?: AbortSignal, callId?: string): Promise<ChromeConsoleResult> {
		if (action.action === "close") {
			await this.close();
			return { state: "closed" };
		}
		if (this.#busy) throw new Error("A Chrome Console operation is already running.");
		this.#busy = true;
		try {
			signal?.throwIfAborted();
			if (action.action === "open") return await this.#open(action, signal, callId);
			const current = this.#session;
			if (!current?.browser) throw new Error("Open the Console first with /chrome-console.");
			this.#assertCurrent(current, signal);
			if (action.action === "follow") {
				const inspection = current.lastInspection;
				const href = inspection?.links.get(action.link);
				if (!href || inspection?.document !== current.browser.page.url()) {
					throw new Error("Inspect the current page and choose one of its returned link IDs.");
				}
				await this.#navigate(current, href, signal);
			}
			const evidence = await this.#inspect(current, signal);
			if (action.action === "follow") await this.#capture(current, evidence, callId, signal);
			return this.#withPreviewWarnings(current, evidence);
		} finally {
			this.#busy = false;
		}
	}

	async previewLoadBalancer(
		callId: string,
		signal: AbortSignal,
		onCapture?: () => void,
	): Promise<{ stoppedAt?: string; warnings: string[] }> {
		const screenshots = this.screenshots;
		if (!screenshots || this.#session || this.#busy)
			throw new Error("The walkthrough requires its own Console capture session.");
		const context = consoleContext(captureXcshToolExecution(this.settings));
		const link = lookupConsole(context, {
			action: "link",
			query: "http_loadbalancer",
			workspace: "web-app-and-api-protection",
		}).links[0];
		if (!link) throw new Error("No verified HTTP Load Balancers page is available in the active scope.");

		this.#busy = true;
		try {
			await this.#open({ action: "open", view: "home" }, signal);
			const current = this.#session!;
			const page = current.browser!.page;
			const active = AbortSignal.any([signal, current.controller.signal, current.contextSignal]);
			const stoppedAt = await runLoadBalancerWalkthrough(
				page,
				new URL(link.url).pathname,
				async label => {
					await screenshots.capture(callId, () => settledViewport(page, active), { signal: active, label });
					onCapture?.();
				},
				active,
				() => this.#assertCurrent(current, active),
			);
			return { stoppedAt, warnings: current.previewReads?.warnings() ?? [] };
		} finally {
			this.#busy = false;
			await this.close();
		}
	}

	async #open(
		action: Extract<ChromeConsoleAction, { action: "open" }>,
		signal?: AbortSignal,
		callId?: string,
	): Promise<ChromeConsoleResult> {
		const execution = captureXcshToolExecution(this.settings);
		const context = consoleContext(execution);
		const token = execution.environment[XCSH_API_TOKEN];
		if (!context || !token || (execution.delegatedAccess && !execution.delegatedTenant)) {
			throw new Error("Select a token-backed operating profile or a verified managed tenant with /login.");
		}
		if (!isUnchangedConsoleExecution(this.settings, execution))
			throw new Error("The active /login changed. Reopen the Console.");
		const upstream = new URL(context.base);
		const prefix = upstream.pathname === "/" ? "" : upstream.pathname;
		const view = action.view ?? "home";
		let destination = prefix + HOME;
		let expectedAuditRange: AuditRange | undefined;
		if (view === "audit-logs") {
			const resolved = lookupConsole(context, { action: "link", query: auditRoute }).links[0];
			if (!resolved) throw new Error("Audit Logs is unavailable for this Console context.");
			const week = action.range === "7d";
			expectedAuditRange = week ? "7 days" : "24 hours";
			destination = `${new URL(resolved.url).pathname};dateTime=${week ? 604800 : 86400}`;
		}
		if (this.#session && action.display !== undefined && this.#session.display !== action.display) await this.close();
		await this.#closing;
		if (!this.#session) {
			const controller = new AbortController();
			const contextSignal = consoleContextChangeSignal(this.settings);
			const revoke = () => {
				if (this.#session === current) void this.close().catch(() => {});
			};
			const expires = setTimeout(revoke, 60 * 60_000);
			expires.unref();
			const unsubscribeCleanup = postmortem.register("chrome-console", () => this.close());
			const current: OpenSession = {
				execution,
				token,
				prefix,
				mode: this.screenshots ? "preview" : "interactive",
				controller,
				contextSignal,
				expires,
				unsubscribe: () => {
					contextSignal.removeEventListener("abort", revoke);
					unsubscribeCleanup();
				},
				display: action.display,
				nextInspection: 0,
			};
			this.#session = current;
			contextSignal.addEventListener("abort", revoke, { once: true });
			const cancel = () => {
				void this.close().catch(() => {});
			};
			signal?.addEventListener("abort", cancel, { once: true });
			current.started = (async () => {
				this.#assertCurrent(current, signal);
				current.proxy = await startConsoleProxy({
					upstream: upstream.origin,
					prefix,
					token,
					signal: AbortSignal.any([controller.signal, contextSignal]),
					mode: current.mode,
				});
				current.browser = await launchConsoleBrowser({
					signal: controller.signal,
					display: action.display,
					headless: this.screenshots !== undefined,
					proxy: current.proxy,
					onClosed: revoke,
				});
				if (current.mode === "preview")
					current.previewReads = observeConsolePreviewReads(current.browser.page, current.proxy.origin, prefix);
			})();
			try {
				await current.started;
			} catch (error) {
				await this.close();
				throw error;
			} finally {
				signal?.removeEventListener("abort", cancel);
			}
		}
		const current = this.#session;
		if (!current?.proxy) throw new Error("The Chrome Console session closed. Reopen it with /chrome-console.");
		try {
			await this.#navigate(
				current,
				current.proxy.origin + destination,
				signal,
				view === "home" ? "Console Home" : "Audit Logs",
			);
			const evidence = await this.#inspect(current, signal, expectedAuditRange);
			const rangeReady =
				!expectedAuditRange ||
				(evidence.view === "audit-logs" &&
					evidence.timeRange?.replace(/^Last /i, "").toLowerCase() === expectedAuditRange);
			await this.#capture(current, evidence, callId, signal, rangeReady);
			return this.#withPreviewWarnings(
				current,
				evidence,
				rangeReady ? undefined : "The requested Audit Logs time range did not render.",
			);
		} catch (error) {
			await this.close();
			throw error;
		}
	}

	#withPreviewWarnings(session: OpenSession, evidence: ChromeConsoleResult, extra?: string): ChromeConsoleResult {
		const warnings = session.previewReads?.warnings() ?? [];
		if (extra) warnings.push(extra);
		return warnings.length ? { ...evidence, warnings } : evidence;
	}

	async #capture(
		session: OpenSession,
		evidence: ChromeConsoleResult,
		callId?: string,
		signal?: AbortSignal,
		rangeReady = true,
	): Promise<void> {
		if (!this.screenshots || callId === undefined) return;
		this.#assertCurrent(session, signal);
		const active = AbortSignal.any([
			signal ?? this.screenshots.signal,
			session.controller.signal,
			session.contextSignal,
		]);
		await this.screenshots.capture(
			callId,
			async () => {
				if (!rangeReady) throw new Error("The requested Audit Logs range did not render.");
				const page = session.browser!.page;
				const document = page.url();
				const pixels = await settledViewport(page, active);
				if (page.url() !== document) throw new Error("The Console changed pages while capturing.");
				return pixels;
			},
			{
				signal: active,
				error: rangeReady ? "save" : "settle",
				label: browserScreenshotPurpose("chrome_console", evidence),
			},
		);
	}

	#assertCurrent(session: OpenSession, signal?: AbortSignal): void {
		signal?.throwIfAborted();
		if (
			session.controller.signal.aborted ||
			session.contextSignal.aborted ||
			!isUnchangedConsoleExecution(this.settings, session.execution)
		)
			throw new Error("The active /login changed or the Chrome window closed. Reopen the Console.");
	}

	async #navigate(
		session: OpenSession,
		href: string,
		signal?: AbortSignal,
		label: ConsolePageLabel = "the Console page",
	): Promise<void> {
		this.#assertCurrent(session, signal);
		if (!consolePageLink(href, session.proxy!.origin, session.prefix, session.mode))
			throw new Error("Open a Console page in the active context first.");
		const page = session.browser!.page;
		session.lastInspection = undefined;
		session.previewReads?.reset();
		await navigateChromeConsoleDocument(page, href, label, signal).catch(error => {
			this.#assertCurrent(session, signal);
			throw error;
		});
		this.#assertCurrent(session, signal);
		await page.waitForNetworkIdle({ idleTime: 400, timeout: 4500, signal }).catch(() => {});
	}

	async #inspect(
		session: OpenSession,
		signal?: AbortSignal,
		expectedAuditRange?: AuditRange,
	): Promise<ChromeConsoleResult> {
		const page = session.browser!.page;
		const origin = session.proxy!.origin;
		const documentUrl = page.url();
		const current = consolePageLink(documentUrl, origin, session.prefix, session.mode);
		if (!current) throw new Error("Open a Console page in the active context first.");
		const path = current.pathname.slice(session.prefix.length).split(";")[0];
		const signals = [session.controller.signal, session.contextSignal];
		if (signal) signals.push(signal);
		const evidence = await readChromeConsoleEvidence(
			page,
			AbortSignal.any(signals),
			path === AUDIT_LOGS ? expectedAuditRange : undefined,
		);
		this.#assertCurrent(session, signal);
		if (documentUrl !== page.url()) throw new Error("The Console changed pages during inspection. Inspect it again.");
		const inspection = ++session.nextInspection;
		const links = new Map<string, string>();
		const resultLinks: { id: string; label: string }[] = [];
		for (const link of evidence.links) {
			if (resultLinks.length >= 20) break;
			if (!consolePageLink(link.href, origin, session.prefix, session.mode)) continue;
			const id = `${inspection}-${resultLinks.length + 1}`;
			links.set(id, link.href);
			resultLinks.push({ id, label: redact(link.label, session.token) });
		}
		session.lastInspection = { document: documentUrl, links };
		return {
			state: "open",
			view: path === HOME ? "home" : path === AUDIT_LOGS ? "audit-logs" : "console",
			title: redact(evidence.title, session.token),
			headings: evidence.headings.map(heading => redact(heading, session.token)),
			timeRange: evidence.range,
			links: resultLinks,
		};
	}

	async close(): Promise<void> {
		const current = this.#session;
		this.#session = undefined;
		if (!current) return this.#closing;
		current.unsubscribe();
		clearTimeout(current.expires);
		current.controller.abort();
		current.proxy?.close();
		const closing = (async () => {
			await current.started?.catch(() => {});
			await current.browser?.close();
		})();
		this.#closing = closing;
		try {
			await closing;
		} finally {
			if (this.#closing === closing) this.#closing = undefined;
		}
	}
}
