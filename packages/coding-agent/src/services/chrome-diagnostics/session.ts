import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@f5-sales-demo/pi-utils";
import {
	type ConsoleBrowser,
	type ConsoleDisplay,
	chromeConsoleRequirements,
	launchConsoleBrowser,
} from "../chrome-console/browser";
import {
	captureXcshToolExecution,
	consoleContextChangeSignal,
	isUnchangedConsoleExecution,
} from "../context-execution";
import { compareCaptures } from "./compare";
import { inspectCsd } from "./csd";
import { captureHar, harRedactions, NetworkCapture, type NetworkFilter, parseImportedHar } from "./evidence";
import { type FixtureScenario, fixtureScenarios, startFixture } from "./fixture";
import {
	frameStatus,
	type InspectionArea,
	inspectDeploymentDocument,
	inspectPage,
	type Observation,
	observe,
} from "./observer";

type Settings = Parameters<typeof captureXcshToolExecution>[0];

export type ChromeDiagnosticsAction =
	| { action: "open"; origin: string; display?: ConsoleDisplay }
	| { action: "status"; sessionId?: string }
	| { action: "close"; sessionId: string }
	| { action: "capture-start"; sessionId: string; path?: string }
	| { action: "capture-stop" | "capture-export"; captureId: string }
	| { action: "inspect"; area: InspectionArea; id: string; filter?: NetworkFilter }
	| { action: "compare"; baseline: string; candidate: string; restoration?: string; export?: boolean }
	| { action: "fixture"; scenario: FixtureScenario; preview?: boolean };

export interface ChromeDiagnosticsResult {
	state: string;
	sessionId?: string;
	captureId?: string;
	effectiveOrigin?: string;
	startedAt?: string;
	endedAt?: string;
	requests?: number;
	events?: number;
	omissions?: string[];
	findings?: Record<string, unknown>;
	artifact?: { id: string; path: string; mediaType: string };
}

const lifetimeMs = 60 * 60_000;
const captureLimit = 8;
const keepPageAreas = new Set<InspectionArea>(["dom", "accessibility", "scripts", "storage", "performance"]);

type ScopedBrowser = {
	id: string;
	origin: string;
	openedAt: string;
	owner: AbortController;
	capture?: NetworkCapture;
	browser: ConsoleBrowser;
	observation: Observation;
	expires: ReturnType<typeof setTimeout>;
};

export function selectedOrigin(input: string): string {
	if (
		typeof input !== "string" ||
		input.length > 512 ||
		!/^https?:\/\/[^/?#]+\/?$/i.test(input) ||
		/[\s\\]/u.test(input)
	)
		throw new Error("Supply an explicit HTTP or HTTPS origin with no path, query, or credentials.");
	const url = new URL(input);
	if (url.username || url.password || url.pathname !== "/")
		throw new Error("Supply an explicit HTTP or HTTPS origin with no path, query, or credentials.");
	return url.origin;
}

function scopedUrl(origin: string, path = "/"): string {
	if (typeof path !== "string" || path.length > 2048 || !path.startsWith("/") || /[\s\\]/u.test(path))
		throw new Error("Choose a URL path within the selected origin.");
	const url = new URL(path, origin);
	if (url.origin !== origin || url.username || url.password)
		throw new Error("Choose a URL path within the selected origin.");
	return url.href;
}

export class ChromeDiagnosticsSession {
	#active?: ScopedBrowser;
	#launchOwner?: AbortController;
	#scopeOwner = new AbortController();
	#closing?: Promise<void>;
	#resetting?: Promise<void>;
	#operation?: Promise<ChromeDiagnosticsResult>;
	#evidence = new Map<
		string,
		{
			capture: NetworkCapture;
			sessionId?: string;
			expiry: ReturnType<typeof setTimeout>;
			csd?: Awaited<ReturnType<typeof inspectCsd>>;
		}
	>();
	#unsubscribe?: () => void;

	constructor(private readonly settings?: Settings) {}

	async execute(request: ChromeDiagnosticsAction, signal?: AbortSignal): Promise<ChromeDiagnosticsResult> {
		signal?.throwIfAborted();
		if (request.action === "close") {
			const active = this.#require(request.sessionId);
			await this.#closeBrowser();
			return {
				state: "closed",
				sessionId: active.id,
				effectiveOrigin: active.origin,
				startedAt: active.openedAt,
				endedAt: new Date().toISOString(),
				captureId: active.capture?.id,
			};
		}
		if (this.#operation || this.#resetting) throw new Error("A Chrome diagnostics operation is already running.");
		this.#watchScope();
		const owner = this.#scopeOwner.signal;
		const operation = this.#run(request, signal ? AbortSignal.any([signal, owner]) : owner);
		this.#operation = operation;
		try {
			return await operation;
		} finally {
			if (this.#operation === operation) this.#operation = undefined;
		}
	}

	#watchScope(): void {
		if (!this.#unsubscribe && this.settings) {
			const scope = consoleContextChangeSignal(this.settings);
			const revoke = () => {
				void this.reset().catch(() => {});
			};
			scope.addEventListener("abort", revoke, { once: true });
			this.#unsubscribe = () => scope.removeEventListener("abort", revoke);
		}
	}

	reset(): Promise<void> {
		this.#resetting ??= this.#reset();
		return this.#resetting;
	}

	async #reset(): Promise<void> {
		try {
			this.#scopeOwner.abort();
			this.#unsubscribe?.();
			this.#unsubscribe = undefined;
			await this.#closeBrowser();
			await this.#operation?.catch(() => {});
		} finally {
			for (const value of this.#evidence.values()) clearTimeout(value.expiry);
			this.#evidence.clear();
			this.#scopeOwner = new AbortController();
			this.#resetting = undefined;
		}
	}

	#require(id: string): ScopedBrowser {
		if (!this.#active || this.#active.id !== id) throw new Error("Choose the current Chrome diagnostics session ID.");
		return this.#active;
	}

	#capture(id: string) {
		const entry = this.#evidence.get(id);
		if (!entry) throw new Error("Choose a capture ID from the current Chrome diagnostics workspace.");
		return entry;
	}

	#begin(browser: ScopedBrowser, fixture = false): NetworkCapture {
		if (browser.capture?.state === "recording") throw new Error("Stop the current Chrome capture first.");
		const capture = new NetworkCapture(browser.origin, browser.browser.version, fixture);
		if (!browser.observation.capabilities.issues) capture.omissions.add("Chrome browser issues unavailable");
		this.#retain(capture, browser);
		browser.capture = capture;
		return capture;
	}

	#retain(capture: NetworkCapture, browser?: ScopedBrowser): void {
		const expiry = setTimeout(() => {
			if (capture.state === "recording") capture.stop("interrupted");
			if (this.#active?.capture === capture) this.#active.capture = undefined;
			this.#evidence.delete(capture.id);
		}, lifetimeMs);
		expiry.unref();
		for (const [id, entry] of this.#evidence) {
			if (this.#evidence.size < captureLimit) break;
			if (entry.capture.state === "recording") continue;
			clearTimeout(entry.expiry);
			this.#evidence.delete(id);
		}
		this.#evidence.set(capture.id, { capture, sessionId: browser?.id, expiry });
	}

	async importHar(origin: string, filename: string): Promise<ChromeDiagnosticsResult> {
		const scope = selectedOrigin(origin);
		if (this.#operation || this.#resetting) throw new Error("A Chrome diagnostics operation is already running.");
		this.#watchScope();
		const signal = this.#scopeOwner.signal;
		const operation = (async () => {
			const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				const info = await file.stat();
				const limit = 8 * 1024 * 1024;
				if (!info.isFile() || info.size > limit) throw new Error("Choose a regular HAR file up to 8 MiB.");
				const buffer = Buffer.alloc(info.size + 1);
				let offset = 0;
				while (offset < buffer.length) {
					const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
					if (!bytesRead) break;
					offset += bytesRead;
				}
				if (offset !== info.size) throw new Error("The HAR file changed while reading.");
				signal.throwIfAborted();
				let raw: unknown;
				try {
					raw = JSON.parse(buffer.subarray(0, offset).toString("utf8"));
				} catch {
					throw new Error("The selected file is not valid HAR JSON.");
				}
				const capture = parseImportedHar(raw, scope);
				this.#retain(capture);
				return { ...capture.summary(), findings: { redactions: harRedactions, omitted: [...capture.omissions] } };
			} finally {
				await file.close();
			}
		})();
		this.#operation = operation;
		try {
			return await operation;
		} finally {
			if (this.#operation === operation) this.#operation = undefined;
		}
	}

	async screenshot(
		id: string,
		review: (image: string, signal: AbortSignal) => Promise<boolean>,
	): Promise<ChromeDiagnosticsResult> {
		if (this.#operation || this.#resetting) throw new Error("A Chrome diagnostics operation is already running.");
		const active = this.#require(id);
		const signal = AbortSignal.any([this.#scopeOwner.signal, active.owner.signal]);
		const operation = (async () => {
			const cdp = active.observation.cdp;
			const before = await frameStatus(cdp);
			if (before.currentOrigin !== active.origin)
				throw new Error("Load the selected document before taking a screenshot.");
			const { cssVisualViewport: viewport } = await cdp.send("Page.getLayoutMetrics");
			const width = Math.min(1440, viewport.clientWidth);
			const height = Math.min(1000, viewport.clientHeight);
			const { data } = await cdp.send("Page.captureScreenshot", {
				format: "jpeg",
				quality: 80,
				captureBeyondViewport: false,
				clip: { x: viewport.pageX, y: viewport.pageY, width, height, scale: 1 },
			});
			const after = await frameStatus(cdp);
			signal.throwIfAborted();
			if (after.loaderId !== before.loaderId || after.currentOrigin !== active.origin)
				throw new Error("The document changed while taking the screenshot.");
			if (data.length > 2_000_000) throw new Error("The screenshot exceeded the preview size limit.");
			const approved = await review(data, signal);
			signal.throwIfAborted();
			const result = { state: approved ? "exported" : "cancelled", sessionId: id, effectiveOrigin: active.origin };
			if (!approved) return result;
			return {
				...result,
				artifact: await saveArtifact("screenshot.jpg", "image/jpeg", Buffer.from(data, "base64"), signal),
			};
		})();
		this.#operation = operation;
		try {
			return await operation;
		} finally {
			if (this.#operation === operation) this.#operation = undefined;
		}
	}

	async #closeBrowser(): Promise<void> {
		this.#launchOwner?.abort();
		const current = this.#active;
		if (!current) return this.#closing;
		this.#active = undefined;
		current.owner.abort();
		clearTimeout(current.expires);
		if (current.capture?.state === "recording") {
			current.capture.omissions.add("Browser closed before capture stopped");
			current.capture.stop("interrupted");
		}
		const closing = current.browser.close();
		this.#closing = closing;
		try {
			await closing;
		} finally {
			if (this.#closing === closing) this.#closing = undefined;
		}
	}

	async #open(
		origin: string,
		signal: AbortSignal,
		display?: ConsoleDisplay,
		fixture = false,
		verification = false,
	): Promise<ScopedBrowser> {
		if (this.#active) throw new Error("Close the current diagnostics session before opening another.");
		await this.#closing;
		signal.throwIfAborted();
		const owner = new AbortController();
		this.#launchOwner = owner;
		const id = randomUUID();
		let browser: ConsoleBrowser | undefined;
		const revoke = () => {
			owner.abort();
			if (this.#active?.id === id) void this.#closeBrowser().catch(() => {});
		};
		try {
			browser = await launchConsoleBrowser({
				signal: AbortSignal.any([signal, owner.signal]),
				display,
				diagnostics: {
					fixtureOrigin: fixture ? origin : undefined,
					verificationOrigin: verification ? origin : undefined,
				},
				onClosed: revoke,
			});
			const observation = await observe(
				browser.page,
				origin,
				() => (this.#active?.id === id ? this.#active.capture : undefined),
				revoke,
				verification,
			);
			signal.throwIfAborted();
			owner.signal.throwIfAborted();
			const expires = setTimeout(revoke, lifetimeMs);
			expires.unref();
			const active = { id, origin, openedAt: new Date().toISOString(), owner, browser, observation, expires };
			this.#active = active;
			return active;
		} catch (error) {
			await browser?.close();
			throw error;
		} finally {
			if (this.#launchOwner === owner) this.#launchOwner = undefined;
		}
	}

	async #navigate(active: ScopedBrowser, destination: string, signal: AbortSignal): Promise<void> {
		const { cdp } = active.observation;
		const cancelled = () => {
			void cdp.send("Page.stopLoading").catch(() => {});
		};
		signal.addEventListener("abort", cancelled, { once: true });
		try {
			signal.throwIfAborted();
			// CDP observes the request and the failure even when the document cannot load.
			const loaded = active.browser.page.waitForNavigation({ waitUntil: "load", timeout: 10_000, signal }).then(
				() => true,
				() => false,
			);
			let failed = false;
			try {
				const result = await cdp.send("Page.navigate", { url: destination });
				failed = Boolean(result.errorText) || (!result.loaderId && !result.isDownload);
				if (result.isDownload) {
					active.capture?.omissions.add("Navigation produced a download instead of a document");
					active.capture?.stop("interrupted");
					failed = true;
				}
			} catch {
				failed = true;
			}
			if (!failed && !(await loaded)) active.capture?.omissions.add("Document load was not confirmed");
			signal.throwIfAborted();
		} finally {
			signal.removeEventListener("abort", cancelled);
		}
	}

	async #status(active: ScopedBrowser): Promise<ChromeDiagnosticsResult> {
		const { frameId, currentOrigin } = await frameStatus(active.observation.cdp);
		return {
			state: currentOrigin === active.origin ? "open" : "awaiting-scoped-document",
			sessionId: active.id,
			captureId: active.capture?.id,
			effectiveOrigin: active.origin,
			startedAt: active.openedAt,
			findings: {
				version: active.browser.version,
				display: active.browser.display,
				currentOrigin,
				targetId: active.observation.targetId,
				frameId,
				cdp: "connected",
				capabilities: active.observation.capabilities,
			},
		};
	}

	async #run(request: ChromeDiagnosticsAction, signal: AbortSignal): Promise<ChromeDiagnosticsResult> {
		switch (request.action) {
			case "open": {
				const active = await this.#open(selectedOrigin(request.origin), signal, request.display);
				return this.#status(active);
			}
			case "status": {
				if (request.sessionId) return this.#status(this.#require(request.sessionId));
				const missing = chromeConsoleRequirements();
				return {
					state: missing.length ? "setup-required" : "ready",
					findings: {
						missing,
						activeSessions: Number(Boolean(this.#active)),
						retainedCaptures: this.#evidence.size,
					},
				};
			}
			case "capture-start": {
				const active = this.#require(request.sessionId);
				const status = await frameStatus(active.observation.cdp);
				const navigation = request.path !== undefined || !status.currentOrigin;
				const destination = navigation ? scopedUrl(active.origin, request.path) : undefined;
				const capture = this.#begin(active);
				try {
					if (destination) await this.#navigate(active, destination, signal);
				} catch (error) {
					capture.stop("interrupted");
					throw error;
				}
				return { ...capture.summary(), sessionId: active.id };
			}
			case "capture-stop": {
				const { capture, sessionId } = this.#capture(request.captureId);
				capture.stop("complete");
				return { ...capture.summary(), sessionId };
			}
			case "capture-export": {
				const { capture, sessionId } = this.#capture(request.captureId);
				if (capture.state === "recording") throw new Error("Stop the capture before exporting it.");
				const artifact = await saveArtifact(
					"capture.har",
					"application/json",
					JSON.stringify(captureHar(capture)),
					signal,
				);
				return {
					...capture.summary(),
					sessionId,
					artifact,
					findings: { redactions: harRedactions, omissions: [...capture.omissions] },
				};
			}
			case "inspect": {
				const saved = this.#evidence.get(request.id);
				if (request.area === "csd") {
					const entry = this.#capture(request.id);
					const { capture, sessionId } = entry;
					if (capture.state === "recording") throw new Error("Stop the Chrome capture before correlating CSD.");
					if (!sessionId)
						return {
							...capture.summary(),
							findings: {
								conclusion: "inconclusive",
								reason: "Live CSD correlation requires a capture made in this workspace.",
							},
						};
					const findings = await inspectCsd(capture, this.settings, signal);
					signal.throwIfAborted();
					entry.csd = findings;
					return { ...capture.summary(), sessionId, findings };
				}
				if (keepPageAreas.has(request.area)) {
					const active = this.#require(request.id);
					const findings = await inspectPage(active.observation, request.area, active.origin);
					signal.throwIfAborted();
					return { ...(await this.#status(active)), findings };
				}
				if (!saved) throw new Error("Choose a capture ID for network, console, issues, or security evidence.");
				const { capture, sessionId } = saved;
				let findings: Record<string, unknown>;
				if (request.area === "console" || request.area === "issues") {
					const events = capture.events.filter(event =>
						request.area === "issues"
							? event.source === "issue"
							: ["console", "exception"].includes(event.source),
					);
					findings = { events: events.slice(0, 30), total: events.length };
				} else if (request.area === "security") {
					const entries = capture.inspect(request.filter);
					findings = {
						requests: entries.requests.map(({ url, security, failure, blockedReason, corsReason }) => ({
							url,
							security,
							failure,
							blockedReason,
							corsReason,
						})),
						matchingRequests: entries.matchingRequests,
					};
				} else {
					findings = capture.inspect(request.filter);
				}
				return { ...capture.summary(), sessionId, findings };
			}
			case "compare": {
				const baseline = this.#capture(request.baseline);
				const candidate = this.#capture(request.candidate);
				const restoration = request.restoration ? this.#capture(request.restoration) : undefined;
				const findings = {
					...compareCaptures(baseline.capture, candidate.capture, restoration?.capture),
					clientSideDefense: { baseline: baseline.csd, candidate: candidate.csd, restoration: restoration?.csd },
				};
				const artifact = request.export
					? await saveArtifact("comparison.json", "application/json", JSON.stringify(findings), signal)
					: undefined;
				return { ...candidate.capture.summary(), findings, artifact };
			}
			case "fixture":
				if (!Object.hasOwn(fixtureScenarios, request.scenario))
					throw new Error("Choose a shipped Chrome fixture scenario.");
				if (request.preview)
					return { state: "preview", findings: { expected: fixtureScenarios[request.scenario] } };
				return this.#runFixture(request.scenario, signal);
			default:
				throw new Error("Choose a Chrome diagnostics action.");
		}
	}

	/** A standalone deployment check owns its browser and never attaches to an existing profile. */
	async captureDeploymentPage(options: {
		origin: string;
		path: string;
		settleMs: number;
		areas: ReadonlySet<"dom" | "accessibility" | "storage">;
		csd: boolean;
		exportHar: boolean;
		signal: AbortSignal;
	}) {
		const origin = selectedOrigin(options.origin);
		const destination = scopedUrl(origin, options.path);
		const signal = options.signal;
		const binding = options.csd && this.settings ? captureXcshToolExecution(this.settings) : undefined;
		const active = await this.#open(origin, signal, undefined, false, true);
		const capture = this.#begin(active);
		capture.verificationScope = { outsideOrigin: 0, restrictedMethod: 0 };
		const deadline = AbortSignal.any([signal, active.owner.signal]);
		const stop = () => {
			void this.#closeBrowser().catch(() => {});
		};
		signal.addEventListener("abort", stop, { once: true });
		let document: Awaited<ReturnType<typeof inspectDeploymentDocument>>;
		try {
			await this.#navigate(active, destination, deadline);
			await delay(options.settleMs, undefined, { signal: deadline });
			document = await inspectDeploymentDocument(active.observation, origin, options.areas);
			deadline.throwIfAborted();
			capture.stop("complete");
		} catch {
			capture.omissions.add(
				signal.aborted ? "Deployment observation cancelled or timed out" : "Deployment observation interrupted",
			);
			capture.stop("interrupted");
		} finally {
			signal.removeEventListener("abort", stop);
			await this.reset();
		}
		const csd =
			binding && this.settings && !signal.aborted && isUnchangedConsoleExecution(this.settings, binding)
				? await inspectCsd(capture, this.settings, signal).catch(() => undefined)
				: undefined;
		const artifact =
			options.exportHar && !signal.aborted
				? await saveArtifact("capture.har", "application/json", JSON.stringify(captureHar(capture)), signal).catch(
						() => undefined,
					)
				: undefined;
		if (options.exportHar && !artifact) capture.omissions.add("HAR export unavailable");
		return { capture, document, csd, artifact };
	}

	async #runFixture(scenario: FixtureScenario, signal: AbortSignal): Promise<ChromeDiagnosticsResult> {
		if (this.#active) throw new Error("Close the active Chrome session before starting a fixture.");
		const fixture = startFixture(scenario);
		const run = async (variant: boolean) => {
			const active = await this.#open(fixture.origin, signal, undefined, true);
			const { cdp } = active.observation;
			const capture = this.#begin(active, true);
			if (variant && scenario === "request-header")
				await cdp.send("Network.setExtraHTTPHeaders", { headers: { "x-xcsh-diagnostic": "variant" } });
			if (variant && scenario === "cold-cache") await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
			if (variant && (scenario === "slow-network" || scenario === "offline")) {
				const offline = scenario === "offline";
				await cdp.send("Network.emulateNetworkConditions", {
					offline,
					latency: offline ? 0 : 300,
					downloadThroughput: offline ? 0 : 128_000,
					uploadThroughput: offline ? 0 : 64_000,
				});
			}
			await this.#navigate(active, fixture.origin, signal);
			if (scenario === "cold-cache") await this.#navigate(active, fixture.origin, signal);
			await delay(150, undefined, { signal });
			const rendered = await cdp
				.send("Runtime.evaluate", {
					expression: 'document.querySelector("#status")?.textContent === "Demo order ready"',
					returnByValue: true,
					timeout: 1000,
				})
				.then(
					value => value.result.value === true,
					() => false,
				);
			const domMarker =
				scenario === "request-header"
					? await cdp
							.send("Runtime.evaluate", {
								expression: 'document.querySelector("#deployment-marker")?.textContent === "Fixture candidate"',
								returnByValue: true,
								timeout: 1000,
							})
							.then(value => value.result.value === true)
					: undefined;
			capture.stop("complete");
			await this.#closeBrowser();
			return { capture, rendered, domMarker };
		};
		try {
			const baseline = await run(false);
			fixture.useVariant();
			const candidate = await run(true);
			return {
				...candidate.capture.summary(),
				findings: {
					expected: fixtureScenarios[scenario],
					checkoutRendered: { baseline: baseline.rendered, candidate: candidate.rendered },
					markerObserved: scenario === "request-header" ? fixture.markerObserved() : undefined,
					domMarkerObserved:
						scenario === "request-header"
							? { baseline: baseline.domMarker, candidate: candidate.domMarker }
							: undefined,
					...compareCaptures(baseline.capture, candidate.capture),
				},
			};
		} finally {
			await this.#closeBrowser();
			await fixture.stop();
		}
	}
}

async function saveArtifact(filename: string, mediaType: string, data: string | Uint8Array, signal: AbortSignal) {
	const parent = join(getAgentDir(), "chrome-diagnostics");
	await mkdir(parent, { recursive: true, mode: 0o700 });
	const root = await mkdtemp(join(parent, "evidence-"));
	try {
		signal.throwIfAborted();
		await chmod(root, 0o700);
		const path = join(root, filename);
		await writeFile(path, data, { mode: 0o600, flag: "wx", signal });
		signal.throwIfAborted();
		return { id: root.slice(parent.length + 1), path, mediaType };
	} catch (error) {
		await rm(root, { recursive: true, force: true });
		throw error;
	}
}
