import { setTimeout as delay } from "node:timers/promises";
import type { CDPSession, HTTPRequest, HTTPResponse, Page } from "puppeteer-core";
import type { OpenAPISpec } from "../../internal-urls/api-spec-types";
import { consolePageLink, HOME } from "./routes";
import {
	retryAfterMs,
	type SurveyCatalog,
	type SurveyFixture,
	type SurveyJob,
	type SurveyResult,
} from "./survey-queue";

type Subject = SurveyFixture & { kind?: string };
type Control = {
	index: number;
	role: string;
	label: string;
	hierarchy: string[];
	href?: string;
	selector?: string;
	action?: "select" | "expand" | "page";
	selected: boolean;
};
type Structure = {
	title: string;
	headings: string[];
	breadcrumbs: string[];
	tableHeaders: string[];
	fields: { label: string; required: boolean; selector?: string }[];
	controls: Control[];
	subjectVerified: boolean;
	readOnlyDrawerSubject: boolean;
	filterRestored: boolean;
	homeWorkspaceSection?: string[];
	tableState: number;
};
type RequestStatus = { method: string; resource: string; status?: number; retryAfter?: string; refusedPath?: string };
type Target = {
	page: Page;
	origin: string;
	prefix: string;
	path: string;
	template: string;
	catalog: SurveyCatalog;
	expected: string[];
	subject?: Subject;
	signal: AbortSignal;
	discover?: boolean;
};

const noAction =
	/^(?:add|create|edit|new|delete|remove|clone|duplicate|import|apply|submit|save|reset|log out|sign out)\b/i;
const controlSelector =
	"a[href],button,[role=link],[role=button],[role=tab],[role=treeitem],summary,[aria-expanded],[rel~=next]";
const controlLimit = 40;
const pageLimit = 12;

// These globals exist only inside Chrome's isolated execution world.
interface BrowserParent {
	querySelector(selector: string): BrowserElement | null;
	querySelectorAll(selector: string): ArrayLike<BrowserElement>;
}

interface BrowserElement extends BrowserParent {
	tagName: string;
	innerText?: string;
	textContent: string | null;
	href?: string;
	value?: string;
	labels?: ArrayLike<BrowserElement>;
	parentElement: BrowserElement | null;
	previousElementSibling: BrowserElement | null;
	getAttribute(name: string): string | null;
	getClientRects(): { length: number };
	matches(selector: string): boolean;
	closest(selector: string): BrowserElement | null;
	click(): void;
}

declare const document: BrowserParent & { title: string };
declare function getComputedStyle(element: BrowserElement): { visibility: string };

function inspectDocument(
	selector: string,
	subject?: Subject,
	workspaceLabels?: string[],
	click?: Control,
): Structure | boolean {
	const label = (element: BrowserElement) =>
		(element.getAttribute("aria-label") || element.textContent || "").trim().replace(/\s+/g, " ").slice(0, 180);
	const visible = (element: BrowserElement) =>
		element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
	const labels = (query: string, root: BrowserParent = document) =>
		Array.from(root.querySelectorAll(query)).filter(visible).map(label).filter(Boolean).slice(0, 40);
	const stableSelector = (element: BrowserElement) => {
		for (const key of ["data-testid", "name", "id"]) {
			const value = element.getAttribute(key);
			if (value && /^[a-zA-Z][\w.-]{0,79}$/.test(value)) return `[${key}="${value}"]`;
		}
		return undefined;
	};
	const controls = Array.from(document.querySelectorAll(selector)).flatMap((element, index): Control[] => {
		if (!visible(element) || element.matches(':disabled,[aria-disabled="true"],[type="submit"]')) return [];
		const text = label(element);
		if (!text) return [];
		const role = element.getAttribute("role") || element.tagName.toLowerCase();
		const nav = element.closest('nav,aside,[role="navigation"],[role="menu"],[role="tree"]');
		const next = /^(?:next|next page|go to next page)$/i.test(text);
		let action: Control["action"];
		if (next && (element.matches("[rel~=next]") || /paginat/i.test(nav?.getAttribute("aria-label") || ""))) {
			action = "page";
		} else if (role === "tab" && element.getAttribute("aria-selected") === "false") {
			action = "select";
		} else if (nav && element.getAttribute("aria-expanded") === "false") {
			action = "expand";
		}
		const href = element.tagName === "A" ? element.href : undefined;
		const hierarchy: string[] = [];
		for (let parent = element.parentElement; parent && hierarchy.length < 6; parent = parent.parentElement) {
			const name = parent.getAttribute("aria-label");
			if (name) hierarchy.unshift(name.trim().slice(0, 180));
		}
		return [
			{
				index,
				role,
				label: text,
				hierarchy,
				href,
				selector: stableSelector(element),
				action,
				selected: element.matches('[aria-selected="true"],[aria-expanded="true"],[aria-current="page"]'),
			},
		];
	});
	if (click) {
		const current = controls.find(control => control.index === click.index);
		const element = document.querySelectorAll(selector)[click.index];
		if (
			!element ||
			current?.label !== click.label ||
			current.role !== click.role ||
			current.action !== click.action ||
			current.href !== click.href
		)
			return false;
		element.click();
		return true;
	}
	const main = document.querySelector("main,[role=main]") ?? document;
	const fields = Array.from(main.querySelectorAll("input,textarea,select,[role=combobox]"))
		.filter(visible)
		.slice(0, 120);
	const subjectScope = document.querySelector('[role="dialog"],dialog[open]') ?? main;
	const subjectFields = Array.from(subjectScope.querySelectorAll("input,dd,[data-field-value]")).filter(visible);
	const subjectValue = (key: RegExp, value: string | undefined) =>
		Boolean(
			value &&
				subjectFields.some(element => {
					const field = element.labels?.[0] ?? element.previousElementSibling;
					return (
						field &&
						key.test(label(field)) &&
						(element.tagName === "INPUT" ? element.value?.trim() : label(element)) === value
					);
				}),
		);
	// The object editor portal renders the visible dialog outside its host element.
	const drawer =
		subject &&
		document.querySelector("vs-stellar-object-editor-overlay") &&
		document.querySelector('[role="dialog"],dialog[open]');
	let readOnlyDrawerSubject = false;
	if (subject && drawer && visible(drawer)) {
		const want = new Set([subject.name, "View", "Form", "JSON"]);
		const exact = new Set<string>();
		for (const element of Array.from(drawer.querySelectorAll("*"))) {
			const value = element.matches("input[readonly],input:disabled")
				? element.value?.trim()
				: element.textContent?.trim();
			if (value && want.has(value) && visible(element)) exact.add(value);
		}
		// The exact documented GET binds the namespace and resource kind when
		// the visible dialog renders only the name.
		readOnlyDrawerSubject = exact.has("View") && exact.has("Form") && exact.has("JSON") && exact.has(subject.name);
	}

	let tableState = 0;
	for (const row of Array.from(main.querySelectorAll("tbody tr,[role=row]")).slice(0, 100)) {
		for (const char of label(row)) tableState = (Math.imul(31, tableState) + char.charCodeAt(0)) | 0;
	}
	let homeWorkspaceSection: string[] | undefined;
	if (workspaceLabels?.length) {
		const section = "your workspaces";
		const desired = new Set([section, ...workspaceLabels.map(label => label.toLowerCase())]);
		const visibleLabels = new Set<string>();
		for (const element of Array.from(document.querySelectorAll("body *"))) {
			const text = element.textContent?.trim().toLowerCase() ?? "";
			if (desired.has(text) && visible(element)) visibleLabels.add(text);
		}
		if (visibleLabels.has(section)) {
			homeWorkspaceSection = workspaceLabels.filter(label => visibleLabels.has(label.toLowerCase()));
		}
	}

	return {
		title: document.title.trim().slice(0, 180),
		headings: labels("h1,h2,h3,[role=heading]", main),
		breadcrumbs: labels(
			'[aria-label*="breadcrumb" i] a,[aria-label*="breadcrumb" i] [aria-current],.breadcrumb-item',
		),
		tableHeaders: labels("th,[role=columnheader]", main),
		fields: fields
			.map(element => ({
				label: element.getAttribute("aria-label") || (element.labels?.[0] ? label(element.labels[0]) : ""),
				required: element.matches('[required],[aria-required="true"]'),
				selector: stableSelector(element),
			}))
			.filter(field => field.label),
		controls: controls.slice(0, 800),
		subjectVerified: Boolean(
			subject &&
				subjectValue(/^(?:object )?name$/i, subject.name) &&
				subjectValue(/^(?:object )?namespace$/i, subject.namespace) &&
				subjectValue(/^(?:object )?(?:kind|type)$/i, subject.kind),
		),
		readOnlyDrawerSubject,
		filterRestored: labels('[role="status"],[data-testid*="chip"],.mat-chip,.filter-chip', main).some(text =>
			text.includes("xcsh-catalog-survey"),
		),
		homeWorkspaceSection,
		tableState,
	};
}

function comparable(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

let documentedObjectReads: Promise<Map<string, Set<string>>> | undefined;

async function subjectReads(target: Target): Promise<Set<string>> {
	const subject = target.subject;
	if (!subject?.kind || !target.path.includes("(overlay:object-editor;mode=view;")) return new Set();
	documentedObjectReads ??= import("../../internal-urls/api-spec-index.generated").then(({ API_SPEC_DATA }) => {
		const reads = new Map<string, Set<string>>();
		for (const api of Object.values(API_SPEC_DATA) as OpenAPISpec[]) {
			for (const [path, operations] of Object.entries(api.paths)) {
				const kind = /^ves\.io\.schema\.(?:[\w]+\.)*([\w]+)\.(?:API|CustomAPI)\.Get$/.exec(
					operations.get?.operationId ?? "",
				)?.[1];
				if (!kind || !/^\/api\/(?:config|web)\/namespaces\/\{namespace\}\/[\w.-]+\/\{name\}$/.test(path)) continue;
				const paths = reads.get(kind) ?? new Set<string>();
				paths.add(path);
				reads.set(kind, paths);
			}
		}
		return reads;
	});
	const allowed = (await documentedObjectReads).get(subject.kind);
	return new Set(
		[...(allowed ?? [])].map(
			path =>
				target.prefix + path.replace("{namespace}", () => subject.namespace).replace("{name}", () => subject.name),
		),
	);
}

function hasMarker(structure: Structure, target: Target, exactObjectRead: boolean): boolean {
	if (target.subject) return structure.subjectVerified || (exactObjectRead && structure.readOnlyDrawerSubject);
	if (target.template === HOME && structure.homeWorkspaceSection?.length) return true;
	const tail = target.template.split(/[;(]/, 1)[0]!.split("/").filter(Boolean).at(-1);
	const expected = [...target.expected, tail ?? ""].map(comparable).filter(value => value.length > 2);
	const markers = [...structure.headings, ...structure.breadcrumbs].map(comparable);
	const pageReady = expected.some(value => markers.some(marker => marker === value || marker.startsWith(`${value} `)));
	if (!pageReady) return false;
	const duration = /;dateTime=(3600|604800)(?:;|$)/.exec(target.template)?.[1];
	if (duration) {
		const range = duration === "3600" ? /^(?:last )?1 hour$/i : /^(?:last )?7 days$/i;
		if (!structure.controls.some(control => range.test(control.label))) return false;
	}
	if (
		target.template.includes(";events=securityEvents") &&
		!structure.controls.some(control => control.selected && comparable(control.label) === "security events")
	)
		return false;
	return !target.template.includes(";logsFilter=") || structure.filterRestored;
}

function routePath(href: string, target: Target): string | undefined {
	const url = consolePageLink(href, target.origin, target.prefix, true);
	return url?.pathname.slice(target.prefix.length);
}

async function inspect(cdp: CDPSession, target: Target, click?: Control): Promise<Structure | boolean> {
	target.signal.throwIfAborted();
	const { frameTree } = await cdp.send("Page.getFrameTree");
	const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
		frameId: frameTree.frame.id,
		worldName: "xcsh-console-survey",
	});
	const workspaceLabels = target.template === HOME ? target.catalog.workspaceLabels() : [];
	const args = [controlSelector, target.subject ?? null, workspaceLabels, click ?? null]
		.map(item => JSON.stringify(item))
		.join(",");
	const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
		contextId: executionContextId,
		returnByValue: true,
		expression: `(${inspectDocument.toString()})(${args})`,
	});
	if (exceptionDetails || result.value === undefined) throw new Error("Chrome could not inspect the survey page.");
	return result.value as Structure | boolean;
}

export async function visitSurveyPage(target: Target) {
	const { page, origin, prefix, path, template, catalog, signal } = target;
	const objectReads = await subjectReads(target);
	let exactObjectRead = false;
	const cdp = await page.createCDPSession();
	const requests: RequestStatus[] = [];
	const discovered = new Map<string, SurveyJob>();
	const controls = new Map<string, Omit<Control, "index" | "href" | "action"> & { destination?: string }>();
	const structure: Omit<Structure, "controls" | "tableState">[] = [];
	let requestsTruncated = false;
	const privatePath = (request: HTTPRequest) => {
		if (!URL.canParse(request.url())) return undefined;
		const url = new URL(request.url());
		return url.origin === origin ? url.pathname : undefined;
	};
	const record = (entry: RequestStatus) => {
		if (requests.length < 2000) requests.push(entry);
		else requestsTruncated = true;
	};
	const response = (reply: HTTPResponse) => {
		const request = reply.request();
		if (request.method() === "GET" && reply.status() === 200) {
			const requested = privatePath(request);
			if (requested && objectReads.has(requested)) exactObjectRead = true;
		}
		record({
			method: request.method(),
			resource: request.resourceType(),
			status: reply.status(),
			...(reply.status() === 405 ? { refusedPath: privatePath(request) } : {}),
			...(reply.status() === 429 ? { retryAfter: reply.headers()["retry-after"] } : {}),
		});
	};
	const failed = (request: HTTPRequest) => {
		record({ method: request.method(), resource: request.resourceType() });
	};
	const finish = (result: SurveyResult) => ({
		result,
		discovered: [...discovered.values()],
		controls: [...controls.values()],
		structure,
		requests,
		requestsTruncated,
		exactObjectRead,
		...(URL.canParse(page.url()) && new URL(page.url()).origin === origin
			? { privateLandingPath: new URL(page.url()).pathname }
			: {}),
		landingScope: !URL.canParse(page.url())
			? "invalid"
			: new URL(page.url()).origin === origin
				? routePath(page.url(), target)
					? "scoped"
					: "local-outside-scope"
				: new URL(page.url()).protocol === "chrome-error:"
					? "browser-error"
					: "external",
	});
	const collect = (current: Structure) => {
		const { controls: candidates, tableState: _tableState, ...details } = current;
		structure.push(details);
		for (const candidate of candidates) {
			const { index, href, action: _action, ...control } = candidate;
			if (noAction.test(control.label)) continue;
			const found = href && routePath(href, target);
			const destination = found ? catalog.normalize(found) : undefined;
			const key = JSON.stringify([
				control.role,
				control.label,
				control.hierarchy,
				destination,
				control.selector ?? index,
			]);
			if (destination && destination !== template)
				discovered.set(destination, { template: destination, path: found });
			controls.set(key, {
				...control,
				selected: Boolean(control.selected || controls.get(key)?.selected),
				destination: destination !== template ? destination : undefined,
			});
		}
	};
	const rateLimit = () => requests.find(request => request.status === 429);
	const landing = () => routePath(page.url(), target);
	page.on("response", response);
	page.on("requestfailed", failed);
	try {
		if (consolePageLink(origin + prefix + path, origin, prefix, true) === undefined)
			return finish({ outcome: "policy-blocked" });
		const response = await page.goto(origin + prefix + path, {
			waitUntil: "domcontentloaded",
			timeout: 20_000,
			signal,
		});
		const documentStatus = response?.status();
		if (documentStatus === 401 || documentStatus === 403) return finish({ outcome: "access-denied" });
		if (documentStatus === 404 || documentStatus === 410) return finish({ outcome: "unavailable" });
		if (documentStatus && documentStatus >= 400 && documentStatus !== 429) return finish({ outcome: "inconclusive" });
		let current: Structure | undefined;
		let previous: Structure | undefined;
		let observedPath: string | undefined;
		const deadline = performance.now() + 6000;
		do {
			const limited = rateLimit();
			if (limited) return finish({ outcome: "rate-limited", retryAfterMs: retryAfterMs(limited.retryAfter, 0) });
			current = (await inspect(cdp, target)) as Structure;
			const loaded = landing();
			if (
				loaded &&
				loaded === observedPath &&
				(hasMarker(current, target, exactObjectRead) || (loaded !== path && current.headings.length > 0)) &&
				JSON.stringify(current) === JSON.stringify(previous)
			)
				break;
			previous = current;
			observedPath = loaded;
			await delay(225, undefined, { signal });
		} while (performance.now() < deadline);

		const finalPath = landing();
		if (!finalPath) return finish({ outcome: "policy-blocked" });
		const normalizedLanding = catalog.normalize(finalPath);
		collect(current);
		if (normalizedLanding !== template) {
			discovered.set(normalizedLanding, { template: normalizedLanding, path: finalPath });
			return finish({ outcome: "redirect", landing: normalizedLanding });
		}
		if (!hasMarker(current, target, exactObjectRead)) {
			const denied = requests.some(
				request => request.resource !== "image" && (request.status === 401 || request.status === 403),
			);
			return finish({ outcome: denied ? "access-denied" : target.subject ? "subject-unconfirmed" : "inconclusive" });
		}
		if (target.discover !== false) {
			const acted = new Set<string>();
			let pages = 0;
			for (let step = 0; step < controlLimit; step++) {
				const choice = current.controls.find(control => {
					if (
						!control.action ||
						noAction.test(control.label) ||
						(control.href && !routePath(control.href, target))
					)
						return false;
					if (control.action === "page") return pages < pageLimit;
					return !acted.has(JSON.stringify([control.role, control.label, control.hierarchy]));
				});
				if (!choice) break;
				acted.add(JSON.stringify([choice.role, choice.label, choice.hierarchy]));
				if (choice.action === "page") pages++;
				const activated = await inspect(cdp, target, choice);
				if (!activated) break;
				await delay(350, undefined, { signal });
				const after = landing();
				if (!after) break;
				if (after !== finalPath) {
					const destination = catalog.normalize(after);
					discovered.set(destination, { template: destination, path: after });
					break;
				}
				const next = (await inspect(cdp, target)) as Structure;
				if (
					choice.action === "page" &&
					next.tableState === current.tableState &&
					JSON.stringify(next.controls) === JSON.stringify(current.controls)
				)
					break;
				collect(next);
				current = next;
			}
		}
		const limited = rateLimit();
		if (limited) return finish({ outcome: "rate-limited", retryAfterMs: retryAfterMs(limited.retryAfter, 0) });
		return finish({ outcome: target.subject ? "subject-verified" : "page-rendered" });
	} catch {
		signal.throwIfAborted();
		const limited = rateLimit();
		return finish(
			limited
				? { outcome: "rate-limited", retryAfterMs: retryAfterMs(limited.retryAfter, 0) }
				: { outcome: "inconclusive" },
		);
	} finally {
		page.off("response", response);
		page.off("requestfailed", failed);
		await cdp.detach().catch(() => {});
	}
}
