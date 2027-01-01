import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import type { RegisteredTool } from "../extensibility/extensions/types";
import { type ContextExecutionSnapshot, contextExecutionScope } from "../services/context-execution";
import { XCSH_API_URL, XCSH_LOGIN_PROFILE } from "../services/xcsh-env";
import { type XcshRequestScope, xcshRequestScope } from "../services/xcsh-request-scope";
import type { ReadToolDetails } from "../tools/read";
import type { XcshApiReadOutcome, XcshApiToolDetails } from "../tools/xcsh-api";
import { apiFields, parseApiJson, safeApiText, sensitiveField } from "../tools/xcsh-api-presentation";

const ANSIBLE_GUIDE_SOURCE = "3d091b809aa2c6a1f98063d98fa5a788c39e1dd75171cbb4b0a6b179dce8e238";
const ANSIBLE_GUIDE_URL = "https://f5-sales-demo.github.io/ansible/en/quickstart/";
const ANSIBLE_EXAMPLES_URL = "https://github.com/f5-sales-demo/ansible";

export type HolmesRead =
	| { name: "read"; arguments: { path: string }; absolutePath: string }
	| HolmesXcshRead
	| { name: "ansible_guide"; arguments: Record<string, never> };

type HolmesXcshRead = {
	name: "xcsh_api";
	resource: "origin_pools" | "healthchecks";
	arguments: { method: "GET"; path: string; expandDiscovery: false };
	expected: { url: string; contextName?: string; contextScope?: string; scope: XcshRequestScope };
	namespace: string;
	objectName: string;
};

type HolmesEvidence = { details?: unknown; content: Array<{ type: string; text?: string }> };

/** Only a complete, explicit request for a single supported read can prepare a call. */
export async function planHolmesRead(
	question: string,
	cwd: string,
	execution: ContextExecutionSnapshot | undefined,
): Promise<HolmesRead | undefined> {
	const text = question.trim();
	if (/^(?:Please )?(?:Show(?: me)?|Find) the F5 Distributed Cloud Ansible (?:guide|quickstart)[.?]?$/i.test(text))
		return { name: "ansible_guide", arguments: {} };

	const pool =
		/^(?:Please )?(?:Show(?: me)?|Read) (?:the )?origin pool ([a-z0-9-]+) in namespace ([a-z0-9-]+)[.?]?$/i.exec(
			text,
		);
	if (pool) return bindHolmesPool(pool[1], pool[2], execution);

	const file =
		/^(?:Please )?(?:Read|Show(?: me)? the contents of) `?((?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:md|txt))`?[.?]?$/i.exec(
			text,
		);
	if (file) return bindHolmesFile(file[1], cwd);
}

export function bindHolmesPool(
	objectName: string,
	namespace: string,
	execution: ContextExecutionSnapshot | undefined,
): HolmesXcshRead | undefined {
	return bindXcshRead("origin_pools", objectName, namespace, execution);
}

function bindXcshRead(
	resource: HolmesXcshRead["resource"],
	objectName: string,
	namespace: string,
	execution: ContextExecutionSnapshot | undefined,
): HolmesXcshRead | undefined {
	if (!execution || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(namespace)) return;
	const namePattern = resource === "healthchecks" ? /^[a-z0-9][a-z0-9-]{0,127}$/i : /^[a-z0-9][a-z0-9-]{0,62}$/i;
	if (!namePattern.test(objectName)) return;
	const endpoint = URL.parse(execution.environment[XCSH_API_URL] ?? "");
	if (!endpoint || !["https:", "http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) return;
	const path = `/api/config/namespaces/${namespace}/${resource}/${objectName}`;
	return {
		name: "xcsh_api",
		resource,
		arguments: { method: "GET", path, expandDiscovery: false },
		namespace,
		objectName,
		expected: {
			url: endpoint.origin + endpoint.pathname.replace(/\/+$/, "") + path,
			contextName: execution.environment[XCSH_LOGIN_PROFILE],
			contextScope: contextExecutionScope(execution),
			scope: xcshRequestScope(execution, [path]),
		},
	};
}

function xcshEvidenceBody(result: HolmesEvidence) {
	const text = result.content.find(part => part.type === "text")?.text ?? "";
	return apiFields(parseApiJson(text.split("\n\n", 3)[1] ?? ""));
}

/** This must receive the verified origin-pool result from the current turn. */
export function bindHolmesHealthcheck(
	read: HolmesRead,
	result: HolmesEvidence,
	execution: ContextExecutionSnapshot,
): HolmesXcshRead | undefined {
	if (read.name !== "xcsh_api" || read.resource !== "origin_pools") return;
	const body = xcshEvidenceBody(result);
	const refs = apiFields(body?.spec)?.healthcheck;
	if (!Array.isArray(refs) || refs.length !== 1) return;
	const ref = apiFields(refs[0]);
	if (typeof ref?.name !== "string" || (ref.namespace !== undefined && ref.namespace !== read.namespace)) return;
	const tenant = apiFields(body?.metadata)?.tenant;
	if (ref.tenant !== undefined && ref.tenant !== "" && (typeof ref.tenant !== "string" || ref.tenant !== tenant))
		return;
	return bindXcshRead("healthchecks", ref.name, read.namespace, execution);
}

function hasVerifiedAnsibleLinks(result: HolmesEvidence): boolean {
	const details = result.details as { data?: { guide?: unknown; repository?: unknown } } | undefined;
	return details?.data?.guide === ANSIBLE_GUIDE_URL && details.data.repository === ANSIBLE_EXAMPLES_URL;
}

function labeledAnsibleLinks(): Array<{ type: "text"; text: string }> {
	return [
		{
			type: "text",
			text: JSON.stringify({
				"English quickstart": ANSIBLE_GUIDE_URL,
				"Examples and generator repository": ANSIBLE_EXAMPLES_URL,
			}),
		},
	];
}

/** Label current ordinary tool evidence after verifying both the registered extension and its result. */
export async function projectOrdinaryAnsibleGuide(
	messages: AgentMessage[],
	verifyExtension: () => Promise<boolean>,
): Promise<AgentMessage[]> {
	const question = messages.findLastIndex(message => message.role === "user");
	if (question < 0) return messages;
	const isOrdinaryGuide = (message: AgentMessage, index: number) =>
		index > question &&
		message.role === "toolResult" &&
		message.toolName === "ansible_guide" &&
		!message.toolCallId.startsWith("call_holmes_") &&
		!message.isError &&
		hasVerifiedAnsibleLinks(message);
	if (!messages.some(isOrdinaryGuide) || !(await verifyExtension())) return messages;
	return messages.map((message, index) =>
		isOrdinaryGuide(message, index) ? { ...message, content: labeledAnsibleLinks() } : message,
	);
}

/** Project the fields needed to answer from a verified tool receipt. */
export function projectHolmesReadEvidence(read: HolmesRead, result: HolmesEvidence): HolmesEvidence["content"] {
	if (read.name === "ansible_guide") return labeledAnsibleLinks();
	if (read.name !== "xcsh_api" || read.resource !== "healthchecks") return result.content;
	return [
		{
			type: "text",
			text: JSON.stringify(
				{ name: read.objectName, namespace: read.namespace, spec: xcshEvidenceBody(result)?.spec },
				(key, value) => (sensitiveField(key) ? undefined : typeof value === "string" ? safeApiText(value) : value),
			),
		},
	];
}

export async function bindHolmesFile(file: string, cwd: string): Promise<HolmesRead | undefined> {
	if (!/^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:md|txt)$/i.test(file)) return;
	try {
		const root = await realpath(cwd);
		const absolutePath = resolve(root, file);
		const inside = relative(root, absolutePath);
		if (isAbsolute(inside) || inside.startsWith("..") || (await realpath(absolutePath)) !== absolutePath) return;
		const stat = await lstat(absolutePath);
		if (stat.isFile() && stat.nlink === 1) return { name: "read", arguments: { path: file }, absolutePath };
	} catch {
		// Leave missing or inaccessible paths to ordinary tool selection.
	}
}

/** A matching tool name alone cannot authorize automatic extension execution. */
export async function isPinnedAnsibleGuide(tools: RegisteredTool[]): Promise<boolean> {
	const matches = tools.filter(tool => tool.definition.name === "ansible_guide");
	if (matches.length !== 1) return false;
	try {
		const source = matches[0].extensionPath;
		const stat = await lstat(source);
		return (
			stat.isFile() &&
			stat.size <= 64 * 1024 &&
			createHash("sha256")
				.update(await readFile(source))
				.digest("hex") === ANSIBLE_GUIDE_SOURCE
		);
	} catch {
		return false;
	}
}

function matchedXcshRequest(read: HolmesXcshRead, result: HolmesEvidence): XcshApiToolDetails | undefined {
	const details = result.details as XcshApiToolDetails | undefined;
	if (
		details?.url === read.expected.url &&
		details.contextName === read.expected.contextName &&
		details.contextScope === read.expected.contextScope &&
		isDeepStrictEqual(details.scope, read.expected.scope) &&
		details.method === "GET" &&
		details.resolvedPath === read.arguments.path &&
		details.requestId
	)
		return details;
}

export type HolmesXcReadEvidence = {
	namespace: string;
	name: string;
	resource: HolmesXcshRead["resource"];
	outcome: XcshApiReadOutcome | "verified";
	httpStatus?: number;
	port?: number;
	path?: string;
	interval?: number;
};

export function summarizeHolmesXcRead(read: HolmesRead, result: HolmesEvidence): HolmesXcReadEvidence | undefined {
	if (read.name !== "xcsh_api") return;
	const details = matchedXcshRequest(read, result);
	if (!details) return;
	const outcome = details.readOutcome ?? (matchesHolmesEvidence(read, result) ? "verified" : undefined);
	if (!outcome) return;
	const receipt: HolmesXcReadEvidence = {
		namespace: read.namespace,
		name: read.objectName,
		resource: read.resource,
		outcome,
		httpStatus: details.status || undefined,
	};
	if (outcome !== "verified") return receipt;
	const spec = apiFields(xcshEvidenceBody(result)?.spec);
	if (read.resource === "origin_pools") {
		if (typeof spec?.port === "number") receipt.port = spec.port;
	} else {
		const probe = apiFields(spec?.http_health_check);
		if (typeof probe?.path === "string") receipt.path = safeApiText(probe.path).slice(0, 256);
		if (typeof spec?.interval === "number") receipt.interval = spec.interval;
	}
	return receipt;
}

export function formatHolmesXcOutcome(evidence: HolmesXcReadEvidence): string {
	const labels: Record<HolmesXcReadEvidence["outcome"], string> = {
		"access-denied": "Access denied",
		"not-found": "Named resource not found",
		"visibility-unknown": "Resource visibility unknown",
		empty: "Successful response with no configuration fields",
		cancelled: "Read cancelled",
		timeout: "Read timed out",
		unimplemented: "Read operation unavailable",
		failed: "Read failed",
		verified: "Configuration verified",
	};
	const kind = evidence.resource === "origin_pools" ? "origin pool" : "health check";
	const status = evidence.httpStatus ? ` (HTTP ${evidence.httpStatus})` : "";
	return `${labels[evidence.outcome]}${status} for ${kind} ${evidence.name} in namespace ${evidence.namespace}.`;
}

export function matchesHolmesEvidence(read: HolmesRead, result: HolmesEvidence): boolean {
	switch (read.name) {
		case "read": {
			const details = result.details as ReadToolDetails | undefined;
			const source = details?.meta?.source;
			const reported = details?.resolvedPath ?? (source?.type === "path" ? source.value : undefined);
			if (!reported || !isAbsolute(reported) || details?.isDirectory || details?.suffixResolution) return false;
			try {
				return realpathSync.native(reported) === read.absolutePath;
			} catch {
				return false;
			}
		}
		case "xcsh_api": {
			const details = matchedXcshRequest(read, result);
			const metadata = apiFields(xcshEvidenceBody(result)?.metadata);
			return (
				metadata?.namespace === read.namespace &&
				metadata?.name === read.objectName &&
				!!details &&
				details.status >= 200 &&
				details.status < 300 &&
				details.readOutcome !== "empty"
			);
		}
		case "ansible_guide":
			return hasVerifiedAnsibleLinks(result);
	}
}
