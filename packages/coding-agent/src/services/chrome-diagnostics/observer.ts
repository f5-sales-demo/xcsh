import type { CDPEvents, CDPSession, Page } from "puppeteer-core";
import { type NetworkCapture, safeUrl } from "./evidence";
import { domTags } from "./scenario";

const diagnosticsWorld = "xcsh-chrome-diagnostics";
const longTaskSupported =
	'typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes.includes("longtask")';

async function observeLongTasks(cdp: CDPSession, frameId: string): Promise<boolean> {
	try {
		const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
			frameId,
			worldName: diagnosticsWorld,
		});
		const { result } = await cdp.send("Runtime.evaluate", {
			expression: longTaskSupported,
			contextId: executionContextId,
			returnByValue: true,
		});
		if (result.value !== true) return false;
		await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
			worldName: diagnosticsWorld,
			source: `(() => {
				if (self !== top || !(${longTaskSupported})) return;
				const tasks = [];
				globalThis.xcshChromeLongTasks = tasks;
				new PerformanceObserver(list => {
					for (const entry of list.getEntries()) {
						if (tasks.length === 30) break;
						tasks.push({ start: entry.startTime, duration: entry.duration });
					}
				}).observe({ type: "longtask", buffered: true });
			})()`,
		});
		return true;
	} catch {
		return false;
	}
}

export const inspectionAreas = [
	"network",
	"console",
	"issues",
	"security",
	"dom",
	"accessibility",
	"scripts",
	"storage",
	"performance",
	"csd",
] as const;
export type InspectionArea = (typeof inspectionAreas)[number];

export const originOf = (value: string): string | undefined => {
	const safe = safeUrl(value);
	return safe ? new URL(safe).origin : undefined;
};

function logCode(source: string, level: string, message: string): string {
	const reason = /mime type/i.test(message)
		? "MIME type"
		: /integrity|digest/i.test(message)
			? "Integrity"
			: /content security policy|\\bCSP\\b/i.test(message)
				? "Content Security Policy"
				: /mixed content/i.test(message)
					? "Mixed content"
					: /\\bCORS\\b|cross-origin request/i.test(message)
						? "CORS"
						: /\\bSameSite\\b|third-party cookie/i.test(message)
							? "Cookie policy"
							: undefined;
	return [source, level, reason].filter(Boolean).join(" / ");
}

type Stack = NonNullable<CDPEvents["Runtime.consoleAPICalled"]["stackTrace"]>;
const location = (frame: Stack["callFrames"][number] | undefined) =>
	frame ? { url: safeUrl(frame.url), line: frame.lineNumber, column: frame.columnNumber } : {};

function browserIssue(event: CDPEvents["Audits.issueAdded"]) {
	const { code, details } = event.issue;
	const mixed = details.mixedContentIssueDetails;
	const csp = details.contentSecurityPolicyIssueDetails;
	const cors = details.corsIssueDetails;
	const blocked = details.blockedByResponseIssueDetails;
	const sri = details.sriMessageSignatureIssueDetails;
	const cookie = details.cookieIssueDetails;
	const path = mixed?.insecureURL ?? csp?.blockedURL ?? cors?.request.url ?? blocked?.request.url ?? sri?.request.url;
	const reasons = [
		mixed?.resolutionStatus,
		csp?.contentSecurityPolicyViolationType,
		cors?.corsErrorStatus.corsError,
		blocked?.reason,
		sri?.error,
		...(cookie?.cookieExclusionReasons.slice(0, 3) ?? []),
		...(cookie?.cookieWarningReasons.slice(0, 3) ?? []),
	];
	return {
		code: [code, ...reasons.filter(Boolean)].join(" / "),
		url: path ? safeUrl(path) : undefined,
		request:
			mixed?.request?.requestId ??
			cors?.request.requestId ??
			blocked?.request.requestId ??
			sri?.request.requestId ??
			cookie?.request?.requestId,
	};
}

export async function observe(
	page: Page,
	origin: string,
	current: () => NetworkCapture | undefined,
	onScopeExit: () => void,
	verification = false,
) {
	const cdp = await page.createCDPSession();
	try {
		await Promise.all([
			cdp.send("Page.enable"),
			cdp.send("Network.enable", { maxPostDataSize: 0 }),
			cdp.send("Runtime.enable"),
			cdp.send("Log.enable"),
		]);
		const { frameTree } = await cdp.send("Page.getFrameTree");
		const { targetInfo } = await cdp.send("Target.getTargetInfo");
		let mainFrame = frameTree.frame.id;
		let leftScope = false;
		const scopeExit = () => {
			if (leftScope) return;
			leftScope = true;
			const capture = current();
			capture?.omissions.add("Top-level navigation left the selected origin");
			capture?.stop("interrupted");
			onScopeExit();
		};
		cdp.on("Page.frameNavigated", ({ frame }) => {
			if (frame.parentId) return;
			mainFrame = frame.id;
			const next = originOf(frame.url);
			if (next !== origin && frame.url !== "about:blank" && !frame.url.startsWith("chrome-error:")) scopeExit();
		});
		cdp.on("Fetch.requestPaused", event => {
			const mainDocument = event.frameId === mainFrame && event.resourceType === "Document";
			const url = URL.canParse(event.request.url) ? new URL(event.request.url) : undefined;
			const outside = url?.origin !== origin;
			const blocked =
				(mainDocument && outside) ||
				(verification &&
					(outside ||
						url?.username ||
						url?.password ||
						!["GET", "HEAD", "OPTIONS"].includes(event.request.method)));
			if (blocked) {
				const scope = current()?.verificationScope;
				if (scope) {
					if (outside) scope.outsideOrigin++;
					else scope.restrictedMethod++;
				}
				void cdp
					.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" })
					.catch(() => {});
				if (mainDocument && outside) scopeExit();
			} else {
				void cdp.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => {});
			}
		});
		await cdp.send("Fetch.enable", {
			patterns: [verification ? { requestStage: "Request" } : { resourceType: "Document", requestStage: "Request" }],
		});
		await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
		cdp.on("Network.requestWillBeSent", event => {
			if (leftScope) return;
			const next = originOf(event.request.url);
			const document = event.type === "Document" && event.frameId === mainFrame;
			const crossOriginDocument = document && next && next !== origin;
			current()?.request(event, !crossOriginDocument && (!verification || next === origin));
			if (crossOriginDocument) scopeExit();
		});
		cdp.on("Network.responseReceived", event => current()?.response(event));
		cdp.on("Network.requestServedFromCache", event => current()?.cache(event.requestId));
		cdp.on("Network.loadingFinished", event => current()?.finish(event));
		cdp.on("Network.loadingFailed", event => current()?.fail(event));
		cdp.on("Runtime.consoleAPICalled", event => {
			if (["error", "warning", "assert", "log", "info"].includes(event.type))
				current()?.event({ source: "console", code: event.type, ...location(event.stackTrace?.callFrames[0]) });
		});
		cdp.on("Runtime.exceptionThrown", ({ exceptionDetails: e }) => {
			const error = e.exception?.className;
			current()?.event({
				source: "exception",
				code:
					error &&
					/^(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|DOMException|AggregateError)$/.test(
						error,
					)
						? error
						: "Uncaught exception",
				url: safeUrl(e.url ?? ""),
				line: e.lineNumber,
				column: e.columnNumber,
			});
		});
		cdp.on("Log.entryAdded", ({ entry }) => {
			if (entry.level === "error" || entry.level === "warning")
				current()?.event({
					source: "console",
					code: logCode(entry.source, entry.level, entry.text.slice(0, 1024)),
					url: safeUrl(entry.url ?? ""),
					line: entry.lineNumber,
					request: entry.networkRequestId,
				});
		});
		cdp.on("Audits.issueAdded", event => current()?.event({ source: "issue", ...browserIssue(event) }));

		const workers = new Map<string, { type: string; url?: string; frame?: string }>();
		const registrations = new Map<string, { scope: string }>();
		cdp.on("Target.targetCreated", ({ targetInfo: info }) => {
			if (!["worker", "shared_worker", "service_worker", "iframe"].includes(info.type) || workers.size >= 50) return;
			workers.set(info.targetId, { type: info.type, url: safeUrl(info.url), frame: info.openerFrameId });
			current()?.omissions.add("Independent frame or worker target traffic was outside the page CDP session");
			current()?.event({ source: "worker", code: info.type, url: safeUrl(info.url), frame: info.openerFrameId });
		});
		cdp.on("Target.targetDestroyed", ({ targetId }) => workers.delete(targetId));
		cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations: update }) => {
			for (const entry of update) {
				const scope = safeUrl(entry.scopeURL);
				if (entry.isDeleted) registrations.delete(entry.registrationId);
				else if (scope && originOf(scope) === origin && registrations.size < 30)
					registrations.set(entry.registrationId, { scope });
			}
		});
		const capability = async (enable: Promise<unknown>) =>
			enable.then(
				() => true,
				() => false,
			);
		const [issues, workerRegistration, longTask, targetDiscovery] = await Promise.all([
			capability(cdp.send("Audits.enable")),
			capability(cdp.send("ServiceWorker.enable")),
			observeLongTasks(cdp, mainFrame),
			capability(cdp.send("Target.setDiscoverTargets", { discover: true })),
		]);
		cdp.once("Inspector.detached", () => {
			const capture = current();
			capture?.omissions.add("Chrome target detached");
			capture?.stop("interrupted");
			onScopeExit();
		});
		return {
			cdp,
			targetId: targetInfo.targetId,
			capabilities: { network: true, issues, workerRegistration, longTask, targetDiscovery },
			workers,
			registrations,
		};
	} catch (error) {
		await cdp.detach().catch(() => {});
		throw error;
	}
}

export type Observation = Awaited<ReturnType<typeof observe>>;

export async function inspectPage(observation: Observation, area: InspectionArea, origin: string) {
	const { cdp } = observation;
	const { frameTree } = await cdp.send("Page.getFrameTree");
	const frames = [frameTree];
	for (let i = 0; i < frames.length && frames.length < 24; i++) {
		for (const child of frames[i].childFrames ?? []) {
			frames.push(child);
			if (frames.length === 24) break;
		}
	}
	const main = frameTree.frame;
	if (originOf(main.url) !== origin) return { state: "awaiting-scoped-document" };
	if (area === "accessibility") {
		const { nodes } = await cdp.send("Accessibility.getFullAXTree", { depth: 3, frameId: main.id });
		return {
			nodes: nodes.slice(0, 30).map(node => ({
				role:
					typeof node.role?.value === "string" && /^[a-zA-Z0-9 ]{1,45}$/.test(node.role.value)
						? node.role.value
						: undefined,
				ignored: node.ignored,
			})),
			omitted: Math.max(0, nodes.length - 30),
		};
	}
	if (area === "storage") {
		const [usage, caches] = await Promise.all([
			cdp.send("Storage.getUsageAndQuota", { origin }),
			cdp.send("CacheStorage.requestCacheNames", { securityOrigin: origin }).catch(() => undefined),
		]);
		return {
			bytes: usage.usage,
			quota: usage.quota,
			storage: usage.usageBreakdown,
			serviceWorkers: [...observation.registrations.values()],
			caches: caches?.caches
				.slice(0, 20)
				.map(cache =>
					/^[a-z0-9_.-]{1,40}$/i.test(cache.cacheName) && !/[a-f0-9]{16,}/i.test(cache.cacheName)
						? cache.cacheName
						: "[redacted]",
				),
			cacheNamesAvailable: caches !== undefined,
		};
	}
	const expressions = {
		dom: `(() => Object.fromEntries(${JSON.stringify(domTags)}.map(tag =>
			[tag, document.getElementsByTagName(tag).length])))()`,
		scripts: `Array.from(document.scripts).slice(0, 50).map(script => [
			script.src, script.type === "module" ? "module" : (script.type === "" || script.type === "text/javascript" ? "classic" : "other")
		])`,
		performance: `(() => {
			const n = performance.getEntriesByType("navigation")[0];
			return {
				milestones: n && {domInteractive: n.domInteractive, domContentLoaded: n.domContentLoadedEventEnd, load: n.loadEventEnd},
				longTasks: globalThis.xcshChromeLongTasks,
				resources: performance.getEntriesByType("resource").slice(0, 30).map(r => [r.name, r.startTime, r.duration, r.transferSize]),
			};
		})()`,
	};
	if (area !== "dom" && area !== "scripts" && area !== "performance") return {};
	const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
		frameId: main.id,
		worldName: diagnosticsWorld,
	});
	const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
		contextId: executionContextId,
		expression: expressions[area],
		returnByValue: true,
		timeout: 3000,
	});
	if (exceptionDetails) throw new Error("Chrome could not summarize the selected document.");
	if (area === "dom")
		return {
			counts: result.value,
			frames: frames.map(({ frame }) => ({ id: frame.id, url: safeUrl(frame.url), parent: frame.parentId })),
			workers: [...observation.workers.values()],
		};
	if (area === "scripts")
		return {
			documentScripts: (result.value as [string, string][]).map(([url, type]) => ({
				url: safeUrl(url),
				inline: !url,
				type,
			})),
		};
	const perf = result.value as {
		milestones?: object;
		resources: [string, number, number, number][];
		longTasks?: { start: number; duration: number }[];
	};
	return {
		milestones: perf.milestones,
		longTasks: (perf.longTasks ?? []).map(task => ({ ...task, frame: main.id })),
		longTasksAvailable: perf.longTasks !== undefined,
		resources: perf.resources.map(([url, start, duration, transferSize]) => ({
			url: safeUrl(url),
			start,
			duration,
			transferSize,
		})),
	};
}

export async function frameStatus(cdp: CDPSession) {
	const {
		frameTree: { frame },
	} = await cdp.send("Page.getFrameTree");
	return { frameId: frame.id, loaderId: frame.loaderId, currentOrigin: originOf(frame.url), url: safeUrl(frame.url) };
}

export async function inspectDeploymentDocument(
	observation: Observation,
	origin: string,
	areas: ReadonlySet<"dom" | "accessibility" | "storage">,
) {
	const { cdp } = observation;
	const before = await frameStatus(cdp);
	if (before.currentOrigin !== origin) return;
	const attempt = <T>(operation: Promise<T>) => operation.catch(() => undefined);
	const [counts, ax, caches] = await Promise.all([
		areas.has("dom") || areas.has("storage")
			? attempt(
					(async () => {
						const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
							frameId: before.frameId,
							worldName: diagnosticsWorld,
						});
						const { result } = await cdp.send("Runtime.evaluate", {
							contextId: executionContextId,
							expression: `({
						dom: Object.fromEntries(${JSON.stringify(domTags)}.map(tag => [tag, document.getElementsByTagName(tag).length])),
						localStorage: (() => { try { return localStorage.length; } catch { return undefined; } })(),
						sessionStorage: (() => { try { return sessionStorage.length; } catch { return undefined; } })(),
					})`,
							returnByValue: true,
							timeout: 3000,
						});
						return result.value as
							| { dom: Record<string, number>; localStorage?: number; sessionStorage?: number }
							| undefined;
					})(),
				)
			: undefined,
		areas.has("accessibility")
			? attempt(cdp.send("Accessibility.getFullAXTree", { frameId: before.frameId }))
			: undefined,
		areas.has("storage")
			? attempt(cdp.send("CacheStorage.requestCacheNames", { securityOrigin: origin }))
			: undefined,
	]);
	const after = await frameStatus(cdp);
	if (after.currentOrigin !== origin || after.loaderId !== before.loaderId || after.url !== before.url) return;
	const roles = ax ? new Map<string, number>() : undefined;
	for (const node of ax?.nodes ?? []) {
		const role = node.role?.value;
		if (roles && !node.ignored && typeof role === "string") roles.set(role, (roles.get(role) ?? 0) + 1);
	}
	return { url: after.url, frameId: after.frameId, ...counts, roles, caches: caches?.caches.length };
}
