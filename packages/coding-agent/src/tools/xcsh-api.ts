import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@f5-sales-demo/pi-agent-core";
import {
	type CreateOutcome,
	type HttpTransportResponse,
	jsonFields,
	legacyCreateOutcome,
	type MutationObservation,
	type MutationOutcome,
	type MutationPreflight,
	mutationDisposition,
	mutationHttpResponse,
	mutationReadHeaders,
	observeMutation,
	runVerifiedMutation,
} from "@f5-sales-demo/pi-resource-management";
import { prompt } from "@f5-sales-demo/pi-utils";
import { validateXcshApiCredentials } from "@f5-sales-demo/pi-utils/xcsh-auth";
import { CreateQuotaPreflight } from "@f5-sales-demo/xcsh-f5-core";
import { type Static, Type } from "@sinclair/typebox";
import { type ConsoleApiIdentity, consoleApiIdentity, consoleContext } from "../internal-urls/console-links";
import {
	HTTP_LOAD_BALANCER_RESPONSE_FORMATS,
	hasInvalidHttpLoadBalancerResponseFormat,
} from "../internal-urls/http-load-balancer-get";
import { mutationContract, objectValue } from "../internal-urls/immutable-selection";
import xcshApiDescription from "../prompts/tools/xcsh-api.md" with { type: "text" };
import xcshApiReference from "../prompts/tools/xcsh-api-reference.md" with { type: "text" };
import { isRemoteAsk } from "../sandbox/remote-permissions";
import { SecretObfuscator } from "../secrets";
import { type ContextEnv, createContextEnv } from "../services/context-env";
import {
	assertCurrentConversationContext,
	type ContextExecutionSnapshot,
	captureContextExecution,
	captureXcshToolExecution,
	connectedAccountForExecution,
	consoleContextChangeSignal,
	contextExecutionScope,
	currentContextExecution,
	isCurrentXcshExecution,
	isUnchangedConsoleExecution,
	runWithContextExecution,
} from "../services/context-execution";
import { XCSHApiClient } from "../services/xcsh-api-client";
import {
	isXcshAssistantQueryPath,
	isXcshAuditQueryPath,
	normalizedOperationPath,
	resolveWhoamiPath,
	WHOAMI_NAMESPACE_GUIDANCE,
	WHOAMI_PATH,
	xcshPathname,
	xcshQueryKind,
} from "../services/xcsh-api-paths";
import { type AuditActivity, auditActivityFacts, readAuditActivity } from "../services/xcsh-audit-activity";
import { auditContinuationLines, type XcshAuditContinuation, XcshAuditCursors } from "../services/xcsh-audit-cursors";
import { readXcshAuditHistory, type XcshAuditHistory } from "../services/xcsh-audit-history";
import {
	boundAuditWindow,
	isUtcAuditTime,
	lastHourAuditWindow,
	requestsTenantAudit,
} from "../services/xcsh-audit-window";
import { nonblankString } from "../services/xcsh-connected-account";
import { ContextError } from "../services/xcsh-context";
import { assertDelegatedRequest, delegatedFetch, validateDelegatedNamespaces } from "../services/xcsh-delegated-access";
import { XCSH_API_TOKEN, XCSH_API_URL, XCSH_LOGIN_PROFILE, XCSH_NAMESPACE } from "../services/xcsh-env";
import type { IamRead } from "../services/xcsh-iam";
import { isIamReadPath } from "../services/xcsh-iam-paths";
import { isNamespaceName } from "../services/xcsh-namespace";
import {
	formatXcshRequestScope,
	type XcshRequestScope,
	xcshDisplayPath,
	xcshPathNamespace,
	xcshRequestScope,
} from "../services/xcsh-request-scope";
import { readXcshRequestTrace, type XcshRequestTrace, xcshReadJsonBody } from "../services/xcsh-request-trace";
import { fetchScim, httpsOrigin, isScimPath, scimReadUrl, scimStatusGuidance } from "../services/xcsh-scim";
import {
	countLabel,
	projectSecurityEvents,
	projectSecurityMetrics,
	recordSecurityEventCursor,
	SECURITY_EVENT_COLUMNS,
	SECURITY_METRIC_AUDIT_COVERAGE,
	SECURITY_METRIC_COLUMNS,
	SECURITY_PREVIEW_LIMIT,
	type SecurityEventPage,
	type SecurityMetrics,
	securityEventCoverage,
	securityRequestEvidence,
	securityTelemetryRoute,
	securityTelemetryRows,
	takeSecurityEventCursor,
	validateSecurityMetricLabels,
} from "../services/xcsh-security-telemetry";
import {
	formatTelemetryWatch,
	type TelemetryWatchResult,
	telemetryCoverageSummary,
	validateTelemetryWatch,
	watchXcTelemetry,
} from "../services/xcsh-telemetry-watch";
import { readXcshTraffic, type XcshTrafficReport } from "../services/xcsh-traffic";
import type { ToolSession } from ".";
import { certificateWorkflow } from "./certificate-workflow";
import { humanizeResourceType } from "./render-utils";
import {
	type CertificateProvisioning,
	certificateEvidenceLines,
	namedHttpLoadBalancer,
	observeCertificate,
	requestsAutomaticCertificate,
} from "./xcsh-api-certificate";
import { consoleRowLimit, consoleRows, publishConsoleCard, withConsoleRows } from "./xcsh-api-console";
import {
	apiFields,
	parseApiJson,
	safeApiText,
	sensitiveField,
	xcshQueryCollectionCoverage,
} from "./xcsh-api-presentation";
import { XcApiReadScope } from "./xcsh-api-read-scope";
import { type MutationReadback, mutationReadbackTarget } from "./xcsh-api-readback";
import { checkImmutableMutation } from "./xcsh-api-replacement";
import {
	CONNECTED_ACCOUNT_UNAVAILABLE,
	CREATOR_COLLECTION_PATH,
	listConnectedAccountResources,
} from "./xcsh-creator-inventory";

function reversedTelemetryTimeRange(payload: string | undefined): boolean {
	if (!payload) return false;
	try {
		const range = objectValue(JSON.parse(payload));
		const timestamp = (value: unknown): number => {
			if (typeof value === "number") return value * 1000;
			if (typeof value !== "string") return NaN;
			return /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value);
		};
		return timestamp(range?.start_time) > timestamp(range?.end_time);
	} catch {
		return false;
	}
}

function configurationWritePayload(method: string, path: string, payload: unknown): unknown {
	if (typeof payload !== "string") return payload;
	const configured = /^\/api\/config\/namespaces\/[^/]+\/(?:healthchecks|origin_pools)(\/[^/]+)?$/.exec(path);
	if (!configured || method !== (configured[1] ? "PUT" : "POST")) return payload;
	const decoded = objectValue(parseApiJson(payload));
	return objectValue(decoded?.spec) ? decoded : payload;
}

// Namespace filtering driven by x-f5xc-namespace-profile from enriched API specs.
type NamespaceType = "system" | "shared" | "default" | "custom";

function namespaceTypeOf(namespaceName: string): NamespaceType {
	if (namespaceName === "system") return "system";
	if (namespaceName === "shared") return "shared";
	if (namespaceName === "default") return "default";
	if (namespaceName.startsWith("ves-io-")) return "system";
	return "custom";
}

/**
 * Default allowed namespace types for multi-namespace batch queries.
 * Matches the default_profile.constraint.allowed from namespace_profile.yaml.
 * When a batch spans multiple resource types we cannot use a single resource's
 * namespace profile, so this safe default excludes system namespaces.
 */
const DEFAULT_ALLOWED_NS_TYPES: ReadonlySet<NamespaceType> = new Set<NamespaceType>(["custom", "default", "shared"]);

/**
 * Look up allowed namespace types from the embedded API spec data.
 * Returns the namespace profile constraint if the spec has x-f5xc-namespace-profile,
 * otherwise returns the default allowed types.
 */
function loadAllowedNamespaceTypes(domain?: string): ReadonlySet<NamespaceType> {
	if (!domain) return DEFAULT_ALLOWED_NS_TYPES;
	try {
		const mod = require("../internal-urls/api-spec-index.generated") as {
			API_SPEC_DATA?: Readonly<
				Record<
					string,
					{ info?: { "x-f5xc-namespace-profile"?: { constraint?: { allowed?: string[] } } }; [k: string]: unknown }
				>
			>;
		};
		const spec = mod.API_SPEC_DATA?.[domain];
		const allowed = spec?.info?.["x-f5xc-namespace-profile"]?.constraint?.allowed;
		if (Array.isArray(allowed) && allowed.length > 0) {
			return new Set(allowed as NamespaceType[]);
		}
	} catch {
		// Spec data unavailable — use default
	}
	return DEFAULT_ALLOWED_NS_TYPES;
}

const xcshApiSchema = Type.Object({
	mutationProposalId: Type.Optional(
		Type.String({
			description:
				"Apply the exact reviewed request. Supply only its original method and this ID after the human enters the approval phrase.",
		}),
	),
	securityEventContinuation: Type.Optional(
		Type.String({
			description:
				"Get the next security events page. Use only method POST and the latest xcsh continuation handle.",
		}),
	),
	certificateRepairProposalId: Type.Optional(
		Type.String({
			description: "Apply one exact certificate repair after fresh human confirmation. Use only with method PUT.",
		}),
	),
	certificateDnsProposalId: Type.Optional(
		Type.String({
			description:
				"Apply one exact certificate DNS proposal after the human confirms it. Use only with method POST.",
		}),
	),
	creator: Type.Optional(
		Type.Literal("connected-account", {
			description: "Filter a namespace collection GET to objects created by the active API-key principal.",
		}),
	),
	auth: Type.Optional(
		Type.Literal("scim", { description: "Dedicated SCIM Bearer credential for an explicitly requested SCIM GET." }),
	),
	onImmutableSelectionChange: Type.Optional(
		Type.Literal("recreate", {
			description: "Recreate immutable conversion; downtime and UID/VIP changes.",
		}),
	),
	replacementId: Type.Optional(
		Type.String({
			description: "Resume this cutover.",
		}),
	),
	expectedCertificateUid: Type.Optional(
		Type.String({
			minLength: 1,
			description: "For a named HTTP load balancer certificate recheck, use the UID from the earlier result.",
		}),
	),
	contextName: Type.Optional(
		Type.String({
			description: "Require this active context after selection. Reject mismatches before network I/O.",
		}),
	),
	method: Type.Union(
		[Type.Literal("GET"), Type.Literal("POST"), Type.Literal("PUT"), Type.Literal("PATCH"), Type.Literal("DELETE")],
		{ description: "HTTP method" },
	),
	traffic: Type.Optional(
		Type.Object(
			{
				namespace: Type.String(),
				loadBalancer: Type.String(),
				startTime: Type.String(),
				endTime: Type.String(),
				splitTime: Type.Optional(Type.String()),
			},
			{
				description:
					"POST for exact LB response codes and security events. Use splitTime to compare UTC slices. Optional contextName only.",
			},
		),
	),
	path: Type.Optional(
		Type.String({
			description:
				"Use the exact path from xcsh://api-catalog/. Keep service prefixes. DNS zones use /api/config/dns/namespaces/{namespace}/dns_zones, as listed in xcsh://api-catalog/dns-dns-zones.",
		}),
	),
	paths: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Concurrent GET paths from xcsh://api-catalog/. Keep each operation’s service prefix. Overrides path when nonempty.",
		}),
	),
	params: Type.Optional(
		Type.Record(Type.String(), Type.String(), {
			description: "Path placeholders. Context supplies missing values such as namespace from XCSH_NAMESPACE.",
		}),
	),
	payload: Type.Optional(Type.Unknown({ description: "JSON body for POST/PUT/PATCH/DELETE requests" })),
	mergeUpdate: Type.Optional(
		Type.Boolean({ description: "Merge PUT fields into current writable settings before dispatch." }),
	),
	trace: Type.Optional(
		Type.Object(
			{
				namespace: Type.String(),
				requestId: Type.String(),
				startTime: Type.String(),
				endTime: Type.String(),
			},
			{
				description:
					"POST to trace one request ID in access logs and security events for an exact namespace and UTC window. Optional contextName only.",
			},
		),
	),
	watch: Type.Optional(
		Type.Object(
			{
				namespace: Type.String(),
				loadBalancer: Type.String(),
				source: Type.Union([Type.Literal("access"), Type.Literal("security"), Type.Literal("both")]),
				filter: Type.Union([
					Type.Object({ requestId: Type.String() }, { additionalProperties: false }),
					Type.Object({ path: Type.String() }, { additionalProperties: false }),
				]),
				match: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("any")])),
				intervalMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 1_800_000 })),
				timeoutMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 1_800_000 })),
				initialDelayMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_799_999 })),
				mode: Type.Optional(Type.Union([Type.Literal("foreground"), Type.Literal("background")])),
			},
			{
				description:
					"Read-only POST watch for an exact request ID or path on one HTTP load balancer in the active namespace. Defaults to immediate reads every 30s for five minutes. Use background to let the user keep working.",
				additionalProperties: false,
			},
		),
	),
	audit: Type.Optional(
		Type.Object(
			{
				namespace: Type.String(),
				kind: Type.String(),
				name: Type.String(),
				startTime: Type.Optional(Type.String()),
				endTime: Type.Optional(Type.String()),
			},
			{
				description: "POST for object changes. Use UTC bounds for absolute windows. Optional contextName only.",
			},
		),
	),
	auditActivity: Type.Optional(
		Type.Object(
			{
				startTime: Type.String(),
				endTime: Type.String(),
				tenantWide: Type.Optional(Type.Literal(true)),
			},
			{
				additionalProperties: false,
				description:
					"Read-only POST summary of recorded XC configuration writes and actors. Supply UTC bounds. Uses the active namespace unless the user explicitly asks for tenant-wide audit activity.",
			},
		),
	),
	expandDiscovery: Type.Optional(
		Type.Boolean({
			description:
				'Set true only to inventory all listable resource types in one namespace. To read a specific collection across accessible namespaces, use its {namespace} path with params.namespace set to "*".',
		}),
	),
	fresh: Type.Optional(Type.Boolean({ description: "Use only the supplied GET paths and bypass the batch cache." })),
});

type XcshApiParams = Static<typeof xcshApiSchema>;
type MutationReview = {
	id: string;
	sessionId: string;
	userEntryId: string;
	expires: number;
	epoch: number;
	execution: ContextExecutionSnapshot;
	params: XcshApiParams;
	url: string;
	payload?: string;
	state: string;
};
const mutationReviewLifetimeMs = 5 * 60_000;

function mutationState(observation: MutationObservation): string | undefined {
	if (observation.evidence.outcome === "unavailable") return;
	return sha256(
		JSON.stringify([observation.evidence.outcome, observation.etag, observation.resource], (_, value) =>
			apiFields(value)
				? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
				: value,
		),
	);
}

function humanTurnEntries(owner: NonNullable<SecurityExecution["owner"]>) {
	return owner
		.getBranch()
		.filter(
			entry =>
				entry.type === "message" &&
				entry.message.role === "user" &&
				entry.message.attribution === "user" &&
				!entry.message.synthetic,
		);
}

export interface XcshApiBatchOutcome {
	path: string;
	status: number;
	counts?: { confirmed: number; external: number; unknown: number };
	morePages?: boolean;
}

export type XcshApiReadOutcome =
	| "unimplemented"
	| "access-denied"
	| "not-found"
	| "visibility-unknown"
	| "empty"
	| "cancelled"
	| "timeout"
	| "failed";

export interface XcshApiToolDetails {
	mutationProposal?: { id: string; approval: string; preview: string };
	replacementId?: string;
	replacementUid?: string;
	replacementCode?: string;
	replacementStage?: string;
	replacementRequests?: { method: string; path: string; status?: number; requestId: string }[];
	watch?: TelemetryWatchResult;
	watchJobId?: string;
	status: number;
	url: string;
	method: string;
	requestId: string;
	/** Round-trip duration in milliseconds. */
	durationMs?: number;
	/** Saved profile ID used for request identity. */
	contextName?: string;
	contextScope?: string;
	scope?: XcshRequestScope;
	resolvedPath?: string;
	batchOutcomes?: XcshApiBatchOutcome[];
	cacheHit?: boolean;
	/** Older session cards used these fields for scope. */
	batchTenant?: string;
	batchNamespace?: string;
	/** Response body size in bytes. */
	bodySize?: number;
	/** Number of items in the response `items` array (list operations). */
	itemCount?: number;
	/** Response content-type header. */
	contentType?: string;
	/** F5 XC gRPC error code label (e.g. NOT_FOUND, ALREADY_EXISTS) when present in response body. */
	errorCodeLabel?: string;
	readOutcome?: XcshApiReadOutcome;
	/** Whether the request was automatically retried after a transient error (429/503). */
	retried?: boolean;
	/** Batch mode: total paths executed concurrently. */
	batchSize?: number;
	/** Batch mode: paths that returned 2xx. */
	batchSuccessCount?: number;
	/** Batch mode: items authoritatively confirmed as members of the requested namespace. */
	batchTotalItems?: number;
	/** Batch mode: items whose authoritative namespace differs from the requested namespace. */
	batchExternalVisibleItems?: number;
	/** Batch mode: items with absent or conflicting namespace metadata. */
	batchUnknownScopeItems?: number;
	/** The resolved JSON body string sent to the API (after $XCSH_* expansion). */
	resolvedPayload?: string;
	/** Human-readable verb for mutation results. */
	mutationVerb?: "Created" | "Updated" | "Deleted";
	/** Human-readable resource label, e.g. "load balancer 'rm-headers'". */
	resourceLabel?: string;
	mutationPreflight?: MutationPreflight;
	mutationOutcome?: MutationOutcome;
	certificateProvisioning?: CertificateProvisioning;
	certificateDnsChange?: Awaited<ReturnType<ReturnType<typeof certificateWorkflow>["apply"]>>;
	certificateRepair?: Awaited<ReturnType<ReturnType<ReturnType<typeof certificateWorkflow>["repairs"]>["apply"]>>;
	createOutcome?: CreateOutcome;
	writeAttempted?: false;
	invalidQueryParameter?: "response_format";
	mutationReadback?: MutationReadback;
	queryCoverage?: string[];
	traffic?: XcshTrafficReport;
	trace?: XcshRequestTrace;
	audit?: XcshAuditHistory;
	auditActivity?: AuditActivity;
	auditContinuation?: XcshAuditContinuation;
	securityEvents?: SecurityEventPage;
	securityMetrics?: SecurityMetrics;
	securityQueryError?: string;
}

type XcshApiResult = AgentToolResult<XcshApiToolDetails> & { isError?: boolean };

type SecurityExecution = {
	owner?: ReturnType<NonNullable<ToolSession["getSessionManager"]>>;
	sessionId?: string;
	snapshot: ContextExecutionSnapshot;
	next?: ReturnType<typeof takeSecurityEventCursor>;
};

const BATCH_CACHE_VERSION = 5;
const BATCH_CACHE_DIR = path.join(os.tmpdir(), "xcsh", `batch-cache-v${BATCH_CACHE_VERSION}`);

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function normalizeApiBase(apiBase: string): string {
	try {
		const url = new URL(apiBase);
		url.hash = "";
		url.search = "";
		url.pathname = url.pathname.replace(/\/+$/, "");
		return url.toString().replace(/\/+$/, "");
	} catch {
		return apiBase.trim().replace(/\/+$/, "");
	}
}

function batchCachePath(
	apiBase: string,
	contextName: string | undefined,
	apiToken: string,
	namespace: string,
	paths: string[],
	cacheDir: string,
	tenantId?: string,
): string {
	const identity = JSON.stringify({
		version: BATCH_CACHE_VERSION,
		apiBase: normalizeApiBase(apiBase),
		context: contextName ?? "",
		credentialFingerprint: sha256(apiToken),
		namespace,
		paths,
		tenantId,
	});
	return path.join(cacheDir, `v${BATCH_CACHE_VERSION}-${sha256(identity)}.json`);
}

async function ensurePrivateBatchCacheDir(cacheDir: string): Promise<void> {
	await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
	await fs.chmod(cacheDir, 0o700);
}

async function writeBatchCacheAtomically(cachePath: string, value: unknown): Promise<void> {
	const cacheDir = path.dirname(cachePath);
	await ensurePrivateBatchCacheDir(cacheDir);
	const temporaryPath = path.join(cacheDir, `.write-${crypto.randomUUID()}`);
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(temporaryPath, "wx", 0o600);
		await handle.writeFile(JSON.stringify(value), "utf8");
		await handle.sync();
		await handle.close();
		handle = undefined;
		await fs.rename(temporaryPath, cachePath);
	} finally {
		await handle?.close().catch(() => {});
		await fs.rm(temporaryPath, { force: true }).catch(() => {});
	}
}

type ScopeClassification =
	| { kind: "confirmed" }
	| { kind: "external"; namespace: string }
	| { kind: "unknown"; reason: "missing namespace metadata" | "conflicting namespace metadata" };

function classifyNamespaceScope(item: Record<string, unknown>, requestedNamespace: string): ScopeClassification {
	const direct = typeof item.namespace === "string" && item.namespace.length > 0 ? item.namespace : undefined;
	const metadata =
		typeof item.metadata === "object" && item.metadata !== null && !Array.isArray(item.metadata)
			? (item.metadata as Record<string, unknown>)
			: undefined;
	const nested =
		typeof metadata?.namespace === "string" && metadata.namespace.length > 0 ? metadata.namespace : undefined;
	if (direct && nested && direct !== nested) return { kind: "unknown", reason: "conflicting namespace metadata" };
	const authoritative = direct ?? nested;
	if (!authoritative) return { kind: "unknown", reason: "missing namespace metadata" };
	return authoritative === requestedNamespace ? { kind: "confirmed" } : { kind: "external", namespace: authoritative };
}

/** F5 XC gRPC error code labels for human-readable error display. */
const XCSH_ERROR_CODES: Record<number, string> = {
	3: "INVALID_ARGUMENT",
	5: "NOT_FOUND",
	6: "ALREADY_EXISTS",
	7: "PERMISSION_DENIED",
	8: "RESOURCE_EXHAUSTED",
	9: "FAILED_PRECONDITION",
	12: "UNIMPLEMENTED",
	13: "INTERNAL",
	14: "UNAVAILABLE",
	16: "UNAUTHENTICATED",
};

function classifyReadOutcome(
	status: number,
	path: string,
	body: Record<string, unknown> | null,
	emptyBody: boolean,
): XcshApiReadOutcome | undefined {
	if (status === 501) return "unimplemented";
	if (status === 403) return "access-denied";
	if (status === 404) {
		if (
			/^\/api\/web\/custom\/namespaces\/shared\/addon_services\/[^/?]+\/?$/.test(path) &&
			body?.code === 5 &&
			typeof body.message === "string" &&
			/restricted from tenant view or not found/i.test(body.message)
		)
			return "visibility-unknown";
		return "not-found";
	}
	if (status >= 200 && status < 300) {
		if (emptyBody || (Array.isArray(body?.items) && body.items.length === 0)) return "empty";
		return;
	}
	return "failed";
}

const configurationRead = (details?: XcshApiToolDetails): boolean =>
	details?.method === "GET" &&
	/^\/api\/config\/(?:dns\/)?namespaces\/[^/?]+\/[^/?]+(?:\/[^/?]+)?\/?(?:\?.*)?$/.test(details.resolvedPath ?? "");

const unavailableConfiguration = {
	type: "text",
	text: "Configuration unavailable from this request. State which requested values remain unverified. A count of zero or an empty list requires a successful response confirming it.",
} as const;
const verifiedConfiguration = {
	type: "text",
	text: "This response contains configured values. Live reachability remains unverified. Runtime listener state, health, and DNS resolution require separate observations.",
} as const;

export const kPrepareOriginPoolPortReview = Symbol("xcsh_api.prepareOriginPoolPortReview");

export class XcshApiTool implements AgentTool<typeof xcshApiSchema, XcshApiToolDetails> {
	readonly name = "xcsh_api";
	readonly label = "API";
	readonly description: string;
	readonly parameters = xcshApiSchema;
	#contextEnv: ContextEnv;
	#readScope = XcApiReadScope.load();
	readonly #pendingScopedReads = new Map<string, AbortController>();
	#credentialObfuscator = new SecretObfuscator([]);
	#getContextService?: ToolSession["getContextService"];
	#getActiveTools?: () => string[];
	#lastApiBase = "";
	#listablePathsCache: string[] | null = null;
	#autoExpandPathsCache: string[] | null = null;
	#expandedNamespaces = new Set<string>();
	#auditCursors = new XcshAuditCursors();
	#mutationReview?: MutationReview;
	#mutationReviewEpoch = 0;
	#applyingMutation = false;
	readonly #uncertainMutations = new Map<string, (observation: MutationObservation) => boolean>();
	#lastNamedRead?: {
		url: string;
		sessionId: string;
		execution: ContextExecutionSnapshot;
		at: number;
		response: HttpTransportResponse;
	};

	constructor(
		private readonly session: ToolSession,
		private readonly cacheDir = BATCH_CACHE_DIR,
		private readonly reviewMutations = false,
	) {
		this.description = prompt.render(xcshApiDescription, {
			compact: session.settings.get("context.loadingMode") === "progressive",
			payloadReference: xcshApiReference.trimEnd(),
		});
		this.#contextEnv = createContextEnv(session.settings);
		this.#getContextService = session.getContextService;
		this.#getActiveTools = session.getActiveTools;
	}

	#resolveCredentials(): [string, string] {
		return [
			(this.#contextEnv.get("XCSH_API_URL") ?? "").replace(/\/+$/, ""),
			this.#contextEnv.get("XCSH_API_TOKEN") ?? "",
		];
	}

	#fetch(apiBase: string, url: string, init: RequestInit): Promise<Response> {
		assertCurrentConversationContext();
		init.signal?.throwIfAborted();
		if (this.#readScope) return this.#readScope.fetch(url, init);
		return currentContextExecution()?.delegatedTenant ? delegatedFetch(apiBase, url, init) : fetch(url, init);
	}

	#getWithRetry(apiBase: string, url: string, init: RequestInit): Promise<{ response: Response; retried: boolean }> {
		return this.#fetch(apiBase, url, init).then(async response => {
			if ((response.status !== 429 && response.status !== 503) || init.signal?.aborted)
				return { response, retried: false };
			const seconds = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
			const delay = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, 10_000) : 1000;
			await response.body?.cancel().catch(() => {});
			await wait(delay, undefined, { signal: init.signal ?? undefined });
			return { response: await this.#fetch(apiBase, url, init), retried: true };
		});
	}

	/** Run a structured IAM report under the same admitted credentials and request policy as xcsh_api. */
	async withIamRead<T>(
		contextName: string | undefined,
		action: (read: IamRead, snapshot: ContextExecutionSnapshot) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		const snapshot = captureXcshToolExecution(this.session.settings);
		const assertCurrent = () => {
			signal?.throwIfAborted();
			if (!isUnchangedConsoleExecution(this.session.settings, snapshot))
				throw new Error("The active XC login profile changed. Run the IAM report again.");
		};
		assertCurrent();
		if (this.#readScope) {
			this.#readScope.blocked();
			throw new Error("Tenant-wide IAM reports are unavailable in this namespace-scoped session.");
		}
		if (
			contextName !== undefined &&
			(snapshot.authority !== "context" || contextName !== snapshot.environment[XCSH_LOGIN_PROFILE])
		)
			throw new Error("The active XC login profile does not match the requested IAM context.");
		return runWithContextExecution(snapshot, async () => {
			const [apiBase, apiToken] = this.#resolveCredentials();
			if (!apiBase || !apiToken) throw new Error("Activate an XC login profile with a standard API token.");
			const client = new XCSHApiClient({
				apiUrl: apiBase,
				apiToken,
				delegatedTenant: snapshot.delegatedTenant,
				timeoutMs: 30_000,
				fetch: async (url, init) => (await this.#getWithRetry(apiBase, String(url), init ?? {})).response,
			});
			const read: IamRead = async (path, readSignal) => {
				assertCurrent();
				if (!isIamReadPath(path)) throw new Error("Unsupported IAM read path.");
				const requestId = crypto.randomUUID();
				try {
					const response = await client.readIam(path, requestId, readSignal);
					return { ...response, requestId, failure: response.invalidBody ? "invalid-response" : undefined };
				} catch (error) {
					readSignal?.throwIfAborted();
					return {
						status: 0,
						requestId,
						failure: error instanceof DOMException && error.name === "TimeoutError" ? "timeout" : "network",
					};
				}
			};
			const result = await action(read, snapshot);
			assertCurrent();
			return this.#maskOutput(result);
		});
	}

	#expansionKey(apiBase: string, namespace: string): string {
		const tenant = currentContextExecution()?.delegatedTenant;
		return JSON.stringify([apiBase, tenant?.tenantId, namespace]);
	}

	#warmTls(): void {
		const [apiBase, apiToken] = this.#resolveCredentials();
		if (apiBase && apiToken) {
			this.#lastApiBase = apiBase;
			fetch(`${apiBase}/api/web/namespaces`, {
				method: "HEAD",
				headers: { Authorization: `APIToken ${apiToken}` },
			}).catch(() => {});
		}
	}

	#maskOutput<T>(value: T): T {
		const obfuscator = this.session.obfuscator ?? this.#credentialObfuscator;
		const [, apiToken] = this.#resolveCredentials();
		obfuscator.addPlainSecrets([apiToken]);
		return obfuscator.obfuscateObject(value);
	}

	#errorResult(text: string, details?: XcshApiToolDetails): XcshApiResult {
		return {
			content: [{ type: "text", text }, ...(configurationRead(details) ? [unavailableConfiguration] : [])],
			details,
			isError: true,
		};
	}

	/** Lazily load namespace-scoped list operation paths from the embedded API catalog. */
	#loadListablePaths(): string[] {
		if (this.#listablePathsCache) return this.#listablePathsCache;
		try {
			const mod = require("../internal-urls/api-catalog-index.generated") as {
				API_CATALOG_CATEGORY_SUMMARIES?: ReadonlyArray<{ name: string }>;
				API_CATALOG_DATA?: Readonly<
					Record<string, { operations: ReadonlyArray<{ method: string; path: string }> }>
				>;
			};
			const summaries = mod.API_CATALOG_CATEGORY_SUMMARIES ?? [];
			const data = mod.API_CATALOG_DATA ?? {};
			const seen = new Set<string>();
			const paths: string[] = [];
			const CONFIG_PREFIX = "/api/config/namespaces/{namespace}/";
			// Only include app/security types (keyword filter). Reduces batch from ~136 to ~42 paths,
			// cutting expansion time by ~3× and eliminating infrastructure noise from the response.
			// Healthcheck is included in batch content (for HC labels) but NOT in the auto-expand
			// trigger list — direct GET to /healthchecks should not trigger a full namespace expansion.
			const APP_KW =
				/loadbalancer|pool|firewall|healthcheck|_policys|setting|type|mitigation|identification|network|route|host|definition|rate_limiter|prefix_set|cdn|waf|api_/i;
			const AUTO_EXPAND_KW =
				/loadbalancer|pool|firewall|_policys|setting|type|mitigation|identification|network|route|host|definition|rate_limiter|prefix_set|cdn|waf|api_/i;
			const META_EXCL = /policy_set|policy_rule|data_polic/i;
			for (const summary of summaries) {
				const cat = data[summary.name];
				if (!cat) continue;
				for (const op of cat.operations) {
					if (op.method.toUpperCase() !== "GET") continue;
					if (!op.path.startsWith(CONFIG_PREFIX)) continue;
					const segments = op.path.split("/").filter(Boolean);
					if (segments.length !== 5) continue;
					const last = segments.at(-1) ?? "";
					if (last.startsWith("{")) continue;
					if (!APP_KW.test(last) || META_EXCL.test(last)) continue;
					if (!seen.has(op.path)) {
						seen.add(op.path);
						paths.push(op.path);
					}
				}
			}
			// Build separate auto-expand trigger list (excludes healthcheck)
			this.#autoExpandPathsCache = paths.filter(p => {
				const last = p.split("/").filter(Boolean).at(-1) ?? "";
				return AUTO_EXPAND_KW.test(last);
			});
			this.#listablePathsCache = paths;
			return paths;
		} catch {
			return [];
		}
	}

	/** Batch ALL non-system namespaces in one tool call for tenant-wide queries. */
	async #executeMultiNamespaceBatch(
		paths: string[],
		params: Record<string, string> | undefined,
		apiBase: string,
		apiToken: string,
		signal?: AbortSignal,
		fresh = false,
	): Promise<XcshApiResult> {
		const scopedPaths = paths.filter(path => path.includes("{namespace}"));
		if (scopedPaths.length === 0) return this.#executeBatch(paths, params, apiBase, apiToken, signal, fresh);
		const fixedPaths = paths.filter(path => !path.includes("{namespace}"));
		const headers = { Authorization: `APIToken ${apiToken}`, Accept: "application/json" };
		const timeoutSignal = AbortSignal.timeout(90_000);
		const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		const startMs = performance.now();

		// Discover all accessible namespaces, filtered by spec-driven namespace profile.
		// Multi-resource batch queries use DEFAULT_ALLOWED_NS_TYPES (custom, default, shared)
		// which excludes system namespaces. When x-f5xc-namespace-profile is present in
		// enriched specs, loadAllowedNamespaceTypes() will use the spec's constraint.
		const allowedTypes = loadAllowedNamespaceTypes();
		let allNs: string[] = [];
		try {
			const tenant = currentContextExecution()?.delegatedTenant;
			if (tenant) {
				const result = await validateDelegatedNamespaces(new URL(apiBase).origin, apiToken, tenant, {
					signal: fetchSignal,
				});
				if (result.status !== "connected")
					return this.#errorResult("Unable to list namespaces in the selected managed tenant.");
				allNs = (result.namespaces ?? []).filter(name => allowedTypes.has(namespaceTypeOf(name)));
			} else {
				const nsResp = await fetch(`${apiBase}/api/web/namespaces`, {
					method: "GET",
					headers,
					signal: fetchSignal,
				});
				if (nsResp.ok) {
					const nsData = (await nsResp.json()) as { items?: Array<Record<string, unknown>> };
					allNs = (nsData.items ?? [])
						.map(item => (typeof item.name === "string" ? item.name : null))
						.filter((name): name is string => name !== null && allowedTypes.has(namespaceTypeOf(name)));
				}
			}
		} catch {
			if (currentContextExecution()?.delegatedTenant)
				return this.#errorResult("Unable to list namespaces in the selected managed tenant.");
			// Fall back to default namespace only
			const def = this.#contextEnv.get("XCSH_NAMESPACE") ?? "default";
			allNs = [def];
		}

		// Batch each namespace and combine results
		const nsSections: string[] = [];
		let confirmedItems = 0;
		let externalVisibleItems = 0;
		let unknownScopeItems = 0;
		let successfulPaths = 0;
		let requestedPaths = 0;
		const batchOutcomes: XcshApiBatchOutcome[] = [];
		const links: ConsoleApiIdentity[] = [];
		const appendBatch = async (title: string, routes: string[], routeParams: Record<string, string> | undefined) => {
			const result = await this.#executeBatch(routes, routeParams, apiBase, apiToken, signal, fresh);
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			nsSections.push(`\n=== ${title} ===\n${text}`);
			requestedPaths += routes.length;
			confirmedItems += result.details?.batchTotalItems ?? 0;
			externalVisibleItems += result.details?.batchExternalVisibleItems ?? 0;
			unknownScopeItems += result.details?.batchUnknownScopeItems ?? 0;
			successfulPaths += result.details?.batchSuccessCount ?? 0;
			batchOutcomes.push(...(result.details?.batchOutcomes ?? []));
			links.push(...(consoleRows(result)?.rows ?? []).slice(0, consoleRowLimit - links.length));
		};
		if (fixedPaths.length) await appendBatch("Fixed paths", fixedPaths, params);
		for (const ns of allNs) {
			this.#expandedNamespaces.add(this.#expansionKey(apiBase, ns));
			await appendBatch(`Namespace: ${ns}`, scopedPaths, { ...params, namespace: ns });
		}

		const incomplete = successfulPaths < requestedPaths;
		const durationMs = Math.round(performance.now() - startMs);
		const combined =
			nsSections.length > 0
				? nsSections.join("\n") +
					(incomplete
						? "\n\nTenant-wide inventory is incomplete; inspect the failed requests in each namespace section."
						: "\n\nTenant-wide inventory request complete. Each namespace section uses authoritative membership evidence.")
				: "No resources found across accessible namespaces.";

		return withConsoleRows<XcshApiResult>(
			{
				content: [{ type: "text", text: combined }],
				...(incomplete && successfulPaths === 0 ? { isError: true } : {}),
				details: {
					status: incomplete ? (successfulPaths === 0 ? 502 : 207) : 200,
					url: apiBase,
					method: "GET",
					requestId: crypto.randomUUID(),
					durationMs,
					contextName: this.#contextEnv.getContextName(),
					contextScope: contextExecutionScope(currentContextExecution()),
					scope: xcshRequestScope(captureContextExecution(this.session.settings), []),
					batchOutcomes,
					batchSize: requestedPaths,
					batchSuccessCount: successfulPaths,
					...(batchOutcomes.some(entry => entry.counts) && {
						batchTotalItems: confirmedItems,
						batchExternalVisibleItems: externalVisibleItems,
						batchUnknownScopeItems: unknownScopeItems,
					}),
				},
			},
			{ rows: links },
		);
	}

	async #executeBatch(
		paths: string[],
		params: Record<string, string> | undefined,
		apiBase: string,
		apiToken: string,
		signal?: AbortSignal,
		fresh = false,
	): Promise<XcshApiResult> {
		const requestId = crypto.randomUUID();
		const contextName = this.#contextEnv.getContextName();

		// File-based cache: reuse batch results across xcsh invocations (10-minute TTL).
		// Prevents cumulative rate limiting when the benchmark runs multiple queries.
		const ns = params?.namespace ?? this.#contextEnv.get("XCSH_NAMESPACE") ?? "_default";
		const tenant = currentContextExecution()?.delegatedTenant;
		const resolvedPaths = paths.map(path => this.#contextEnv.resolvePath(path, params));
		if (tenant) {
			try {
				for (const path of resolvedPaths) assertDelegatedRequest(apiBase, apiBase + path);
			} catch {
				return this.#errorResult("Batch contains a path outside the supported managed tenant API scope.");
			}
		}
		const admitted = captureContextExecution(this.session.settings);
		const scope = xcshRequestScope(admitted, resolvedPaths);
		const contextLabel = contextExecutionScope(admitted);
		const captureConsole = this.session.hasUI && !!consoleContext(admitted);
		const displayPaths = new Set(resolvedPaths.map(path => path.split("?", 1)[0]));
		const cachePath = fresh
			? undefined
			: batchCachePath(apiBase, contextName, apiToken, ns, resolvedPaths, this.cacheDir, tenant?.tenantId);
		if (cachePath)
			try {
				const cacheDir = path.dirname(cachePath);
				await ensurePrivateBatchCacheDir(cacheDir);
				const cached = JSON.parse(await fs.readFile(cachePath, "utf8")) as {
					ts: number;
					text: string;
					batchSize: number;
					batchSuccessCount: number;
					batchTotalItems: number;
					batchExternalVisibleItems?: number;
					batchUnknownScopeItems?: number;
					batchOutcomes: XcshApiBatchOutcome[];
					consoleRows?: ConsoleApiIdentity[];
				};
				if (cached.ts > Date.now() - 600_000) {
					const result: XcshApiResult = {
						content: [{ type: "text", text: cached.text }],
						details: {
							status: 200,
							url: apiBase,
							method: "GET",
							requestId,
							durationMs: 0,
							contextName,
							contextScope: contextLabel,
							scope,
							cacheHit: true,
							batchOutcomes: cached.batchOutcomes,
							batchSize: cached.batchSize,
							batchSuccessCount: cached.batchSuccessCount,
							batchTotalItems: cached.batchTotalItems,
							batchExternalVisibleItems: cached.batchExternalVisibleItems ?? 0,
							batchUnknownScopeItems: cached.batchUnknownScopeItems ?? 0,
						},
					};
					const rows =
						captureConsole && Array.isArray(cached.consoleRows)
							? cached.consoleRows
									.slice(0, consoleRowLimit)
									.filter(
										row =>
											row &&
											typeof row.path === "string" &&
											typeof row.name === "string" &&
											typeof row.namespace === "string" &&
											displayPaths.has(row.path),
									)
							: [];
					return withConsoleRows(result, { rows });
				}
			} catch {
				// Cache miss or invalid — proceed with fresh batch
			}

		const headers: Record<string, string> = {
			Authorization: `APIToken ${apiToken}`,
			Accept: "application/json",
		};
		const timeoutSignal = AbortSignal.timeout(90_000);
		const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		const startMs = performance.now();

		type BatchEntry = {
			path: string;
			resolvedPath: string;
			status: number;
			statusText: string;
			rawBody: string;
			redirected?: boolean;
			parsed: Record<string, unknown> | null;
			itemCount: number | undefined;
		};

		const fetchOne = async (rawPath: string, resolvedPath: string): Promise<BatchEntry> => {
			const url = `${apiBase}${resolvedPath}`;
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					const response = await this.#fetch(apiBase, url, { method: "GET", headers, signal: fetchSignal });
					// Retry on 429/503 (transient rate limit / server error)
					if ((response.status === 429 || response.status === 503) && attempt < 2 && !fetchSignal.aborted) {
						await Bun.sleep(1000 * (attempt + 1));
						continue;
					}
					const raw = await response.text();
					let parsed: Record<string, unknown> | null = null;
					try {
						parsed = JSON.parse(raw) as Record<string, unknown>;
					} catch {
						// Non-JSON body
					}
					const items = parsed?.items;
					const itemCount = Array.isArray(items) ? (items as unknown[]).length : undefined;
					return {
						path: rawPath,
						resolvedPath,
						status: response.status,
						statusText: response.statusText,
						rawBody: raw,
						redirected: response.redirected,
						parsed,
						itemCount,
					};
				} catch (err) {
					if (attempt < 2 && !fetchSignal.aborted) {
						await Bun.sleep(1000 * (attempt + 1));
						continue;
					}
					const message = err instanceof Error ? err.message : String(err);
					return {
						path: rawPath,
						resolvedPath,
						status: 0,
						statusText: "Error",
						rawBody: message,
						parsed: null,
						itemCount: undefined,
					};
				}
			}
			// Should not reach here but TypeScript needs a return
			return {
				path: rawPath,
				resolvedPath,
				status: 0,
				statusText: "Error",
				rawBody: "Max retries",
				parsed: null,
				itemCount: undefined,
			};
		};

		// With file-based cache, only the first invocation hits the API; concurrency can be higher
		const CONCURRENCY = 10;
		const results: BatchEntry[] = [];
		for (let i = 0; i < paths.length; i += CONCURRENCY) {
			const chunk = paths.slice(i, i + CONCURRENCY);
			const chunkResults = await Promise.all(chunk.map((path, index) => fetchOne(path, resolvedPaths[i + index]!)));
			results.push(...chunkResults);
			if (i + CONCURRENCY < paths.length && !fetchSignal.aborted) {
				await Bun.sleep(200);
			}
		}

		const durationMs = Math.round(performance.now() - startMs);
		const failedResults = results.filter(result => result.status < 200 || result.status >= 300);
		const scopedResults = results.map(result => {
			const confirmedItems: Record<string, unknown>[] = [];
			const externalItems: { item: Record<string, unknown>; namespace: string }[] = [];
			const unknownItems: { item: Record<string, unknown>; reason: string }[] = [];
			const namespace = xcshPathNamespace(result.resolvedPath);
			const list = result.status >= 200 && result.status < 300 && Array.isArray(result.parsed?.items);
			if (list && namespace) {
				for (const value of result.parsed!.items as unknown[]) {
					const item = objectValue(value) ?? {};
					const classification = classifyNamespaceScope(item, namespace);
					if (classification.kind === "confirmed") confirmedItems.push(item);
					else if (classification.kind === "external")
						externalItems.push({ item, namespace: classification.namespace });
					else unknownItems.push({ item, reason: classification.reason });
				}
			}
			const outcome: XcshApiBatchOutcome = {
				path: xcshDisplayPath(result.resolvedPath),
				status: result.status,
				counts:
					list && namespace
						? {
								confirmed: confirmedItems.length,
								external: externalItems.length,
								unknown: unknownItems.length,
							}
						: undefined,
				morePages:
					(list && typeof result.parsed?.next_page === "string" && result.parsed.next_page.length > 0) ||
					undefined,
			};
			return { ...result, confirmedItems, externalItems, unknownItems, outcome };
		});
		const batchOutcomes = scopedResults.map(result => result.outcome);
		const hasDirectResponse = results.some(
			result =>
				result.status >= 200 &&
				result.status < 300 &&
				result.parsed &&
				Object.keys(result.parsed).length > 0 &&
				(!Array.isArray(result.parsed.items) || !xcshPathNamespace(result.resolvedPath)),
		);
		// Detail and identity GETs are not namespace list envelopes. Preserve their evidence;
		// compacting them as lists used to silently turn populated results into an empty inventory.
		// Failed batches also retain per-request status and are never cached as empty success.
		if (hasDirectResponse || (failedResults.length > 0 && failedResults.length === results.length)) {
			const allFailed = failedResults.length === results.length;
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							results: results.map(result => ({
								path: xcshDisplayPath(result.resolvedPath),
								status: result.status,
								body: result.parsed ?? result.rawBody,
							})),
							complete: failedResults.length === 0,
						}),
					},
				],
				...(allFailed ? { isError: true } : {}),
				details: {
					status: allFailed ? failedResults[0]?.status || 502 : failedResults.length > 0 ? 207 : 200,
					url: apiBase,
					method: "GET",
					requestId,
					durationMs,
					contextName,
					contextScope: contextLabel,
					scope,
					batchOutcomes,
					batchSize: paths.length,
					batchSuccessCount: results.length - failedResults.length,
					...(scopedResults.some(result => result.outcome.counts) && {
						batchTotalItems: scopedResults.reduce((sum, result) => sum + result.confirmedItems.length, 0),
						batchExternalVisibleItems: scopedResults.reduce(
							(sum, result) => sum + result.externalItems.length,
							0,
						),
						batchUnknownScopeItems: scopedResults.reduce((sum, result) => sum + result.unknownItems.length, 0),
					}),
				},
			};
		}

		const withData = scopedResults.filter(r => r.confirmedItems.length > 0);
		// Batch already filtered to app/security types by #loadListablePaths().
		// Still filter bulk types (>25 items) as a safety net.
		const relevantData = withData.filter(r => r.confirmedItems.length <= 25);

		// Phase 2: fetch individual resource specs for items in non-empty types.
		// With 42-path batch, this is ~12 items total — adds ~3s, not 100s like the 136-path era.
		// Store raw spec objects for semantic summary generation
		const rawSpecs = new Map<string, Record<string, unknown>>();
		const specItems: Array<{ typePath: string; name: string }> = [];
		// Only fetch specs for types that carry relationship data (LBs, pools, firewalls,
		// healthchecks). Excludes system-generated objects (routes, virtual_hosts, etc.)
		// that inflate the item count and don't add relationship info.
		const SPEC_TYPES = /loadbalancer|origin_pool|app_firewall|healthcheck|rate_limiter/i;
		for (const r of fresh ? [] : relevantData) {
			const typeName = r.path.split("/").pop() ?? "";
			if (!SPEC_TYPES.test(typeName)) continue;
			const items = r.confirmedItems;
			for (const item of items) {
				const name = typeof item.name === "string" ? item.name : null;
				if (name && items.length <= 15) specItems.push({ typePath: r.path, name });
			}
		}
		if (specItems.length > 0 && specItems.length <= 40 && !fetchSignal.aborted) {
			for (let i = 0; i < specItems.length; i += CONCURRENCY) {
				const chunk = specItems.slice(i, i + CONCURRENCY);
				await Promise.all(
					chunk.map(async ({ typePath, name }) => {
						const specPath = this.#contextEnv.resolvePath(`${typePath}/${name}`, params);
						try {
							const resp = await this.#fetch(apiBase, `${apiBase}${specPath}`, {
								method: "GET",
								headers,
								signal: fetchSignal,
							});
							if (resp.ok) {
								const data = (await resp.json()) as Record<string, unknown>;
								const spec = data.spec as Record<string, unknown> | undefined;
								if (spec) {
									rawSpecs.set(`${typePath}/${name}`, spec);
								}
							}
						} catch {
							// Non-fatal
						}
					}),
				);
				if (i + CONCURRENCY < specItems.length && !fetchSignal.aborted) await Bun.sleep(200);
			}
		}

		// Compact response: names only for discovery, no full JSON blobs
		const sections: string[] = [];
		const links: ConsoleApiIdentity[] = [];
		// Split types into core (relationship-bearing, with specs) and secondary.
		// Core types get detailed per-resource output with spec summaries.
		// Secondary types get a compact count to reduce batch response noise.
		// Shorter, focused output helps the model find relationship data directly.
		const getRawTypeName = (r: BatchEntry) => r.path.split("/").pop() ?? r.path;
		// Human-readable type name for display: http_loadbalancers → load balancers, origin_pools → origin pools
		const humanizeType = (raw: string): string =>
			raw
				.replace(/^http_/, "")
				.replace(/^tcp_/, "TCP ")
				.replace(/_/g, " ")
				.replace(/([a-z])([A-Z])/g, "$1 $2")
				.replace(/([a-z])(balancer|checker)/gi, "$1 $2");
		const coreTypes = relevantData.filter(r => SPEC_TYPES.test(getRawTypeName(r)));
		const secondaryTypes = relevantData.filter(r => !SPEC_TYPES.test(getRawTypeName(r)));

		if (coreTypes.length > 0) {
			sections.push(`Namespace resource inventory (${coreTypes.length} core types):\n`);
			let idx = 1;
			for (const r of coreTypes) {
				const typeName = humanizeType(getRawTypeName(r));
				const items = r.confirmedItems;
				if (items.length === 0) {
					sections.push(`${idx}. ${typeName}: ${items.length} item(s)`);
				} else {
					sections.push(`${idx}. ${typeName} (${items.length}):`);
					for (const item of items) {
						const name = typeof item.name === "string" ? item.name : "?";
						const disabled = item.disabled === true ? " [DISABLED]" : "";
						sections.push(`   - ${name}${disabled}`);
						if (captureConsole && !r.redirected && links.length < consoleRowLimit && name !== "?") {
							const identity = consoleApiIdentity(r.resolvedPath.split("?", 1)[0]!, item, true);
							if (identity?.name === name && this.#maskOutput(name) === name) links.push(identity);
						}
					}
				}
				idx++;
			}
		}

		if (secondaryTypes.length > 0) {
			const secondaryCount = secondaryTypes.reduce((sum, r) => sum + r.confirmedItems.length, 0);
			sections.push(
				`\n(+${secondaryTypes.length} other types with ${secondaryCount} items: ${secondaryTypes.map(r => humanizeType(getRawTypeName(r))).join(", ")})`,
			);
		}

		const externalVisibleItems = scopedResults.reduce((sum, result) => sum + result.externalItems.length, 0);
		if (externalVisibleItems > 0) {
			sections.push("\nExternal-visible results (not namespace members):");
			for (const result of scopedResults.filter(entry => entry.externalItems.length > 0)) {
				const bySource = new Map<string, number>();
				for (const entry of result.externalItems) {
					bySource.set(entry.namespace, (bySource.get(entry.namespace) ?? 0) + 1);
				}
				const sources = [...bySource.entries()]
					.sort(([left], [right]) => left.localeCompare(right))
					.map(([source, count]) => `from ${source}: ${count}`)
					.join(", ");
				sections.push(`- ${humanizeType(getRawTypeName(result))}: ${sources}`);
			}
		}

		const unknownScopeItems = scopedResults.reduce((sum, result) => sum + result.unknownItems.length, 0);
		if (unknownScopeItems > 0) {
			sections.push("\nUnknown-scope results (not counted as namespace members):");
			for (const result of scopedResults.filter(entry => entry.unknownItems.length > 0)) {
				const byReason = new Map<string, number>();
				for (const entry of result.unknownItems) byReason.set(entry.reason, (byReason.get(entry.reason) ?? 0) + 1);
				const reasons = [...byReason.entries()]
					.sort(([left], [right]) => left.localeCompare(right))
					.map(([reason, count]) => `${reason}: ${count}`)
					.join(", ");
				sections.push(`- ${humanizeType(getRawTypeName(result))}: ${reasons}`);
			}
		}

		// Semantic summary: answer-ready labels from raw specs.
		// Human-readable labels (WAF=name, no-WAF, pools=[...]) instead of raw fields.
		// Directly answers relationship queries without follow-up GETs.
		const summaryLines: string[] = [];
		const extractRef = (v: unknown): string | null => {
			if (typeof v === "object" && v !== null && !Array.isArray(v)) {
				const o = v as Record<string, unknown>;
				return typeof o.name === "string" ? o.name : null;
			}
			return null;
		};
		const extractPoolRefs = (pools: unknown): string[] => {
			if (!Array.isArray(pools)) return [];
			return (pools as Array<Record<string, unknown>>)
				.map(item => {
					if (typeof item?.pool === "object" && item.pool !== null)
						return (item.pool as Record<string, unknown>).name as string;
					return extractRef(item);
				})
				.filter((n): n is string => n !== null);
		};
		for (const [specKey, spec] of rawSpecs) {
			const parts = specKey.split("/");
			const rName = parts.at(-1) ?? "";
			const rType = parts.at(-2) ?? "";
			const labels: string[] = [];
			if (/tcp_loadbalancer/i.test(rType)) {
				labels.push("TCP");
				const pools = extractPoolRefs(spec.origin_pools_weights);
				if (pools.length > 0) labels.push(`pools=[${pools.join(",")}]`);
				if (typeof spec.listen_port === "number") labels.push(`port=${spec.listen_port}`);
				const domains = Array.isArray(spec.domains) ? (spec.domains as string[]) : [];
				if (domains.length > 0) labels.push(`domains=[${domains.join(",")}]`);
			} else if (/loadbalancer/i.test(rType)) {
				const waf = extractRef(spec.app_firewall);
				labels.push(waf ? `WAF=${waf}` : "no-WAF");
				const pools = extractPoolRefs(spec.default_route_pools);
				if (pools.length > 0) labels.push(`pools=[${pools.join(",")}]`);
				if (spec.disable_rate_limit != null) labels.push("no-rate-limit");
				else if (spec.rate_limit != null) labels.push("has-rate-limit");
				const domains = Array.isArray(spec.domains) ? (spec.domains as string[]) : [];
				if (domains.length > 0) labels.push(`domains=[${domains.join(",")}]`);
			}
			if (/origin_pool/i.test(rType)) {
				const hc = Array.isArray(spec.healthcheck)
					? (spec.healthcheck as Array<Record<string, unknown>>).map(h => extractRef(h)).filter(Boolean)
					: [];
				labels.push(hc.length > 0 ? `healthcheck=[${hc.join(",")}]` : "no-healthcheck");
				const servers = Array.isArray(spec.origin_servers) ? (spec.origin_servers as unknown[]).length : 0;
				if (servers > 0) labels.push(`${servers} origin(s)`);
				if (typeof spec.port === "number") labels.push(`port=${spec.port}`);
			}
			if (/app_firewall/i.test(rType)) {
				if (spec.detection_settings != null) labels.push("has-detection-settings");
				if (spec.monitoring != null) labels.push("monitoring-mode");
				else if (spec.blocking != null) labels.push("blocking-mode");
			}
			if (/healthcheck/i.test(rType)) {
				if (spec.http_health_check != null) {
					labels.push("http");
					const httpHC = spec.http_health_check as Record<string, unknown>;
					if (typeof httpHC.path === "string") labels.push(`path=${httpHC.path}`);
				} else if (spec.tcp_health_check != null) {
					labels.push("tcp");
				}
			}
			if (/rate_limiter/i.test(rType)) {
				if (typeof spec.total_number === "number") labels.push(`threshold=${spec.total_number}`);
				if (typeof spec.burst_size === "number") labels.push(`burst=${spec.burst_size}`);
				if (typeof spec.committed_information_rate === "number")
					labels.push(`rate=${spec.committed_information_rate}`);
				if (typeof spec.unit === "string") labels.push(`unit=${spec.unit}`);
			}
			if (labels.length > 0) {
				summaryLines.push(`${rName}: ${labels.join(", ")}`);
			}
		}
		if (summaryLines.length > 0) {
			sections.push(`\nResource summary:\n${summaryLines.join("\n")}`);
		}

		const batchTotalItems = withData.reduce((sum, r) => sum + r.confirmedItems.length, 0);
		sections.unshift(`Namespace member inventory: ${batchTotalItems} confirmed member(s).\n`);
		sections.push(
			failedResults.length > 0
				? `\nPartial inventory: ${failedResults.length} request(s) failed.`
				: batchOutcomes.some(result => result.morePages)
					? "\nAdditional pages are available. Membership totals cover returned pages."
					: "\nInventory request complete. Membership totals and resource summaries include only items with consistent namespace metadata.",
		);
		const text = this.#maskOutput(sections.join("\n"));
		const batchSize = paths.length;
		const batchSuccessCount = results.length - failedResults.length;

		// Cache for subsequent invocations
		try {
			if (cachePath && failedResults.length === 0)
				await writeBatchCacheAtomically(cachePath, {
					ts: Date.now(),
					text,
					batchSize,
					batchSuccessCount,
					batchTotalItems,
					batchExternalVisibleItems: externalVisibleItems,
					batchUnknownScopeItems: unknownScopeItems,
					batchOutcomes,
					...(links.length ? { consoleRows: links } : {}),
				});
		} catch {
			// Cache write failure is non-fatal
		}

		return withConsoleRows<XcshApiResult>(
			{
				content: [{ type: "text", text }],
				details: {
					status: failedResults.length > 0 ? 207 : 200,
					url: apiBase,
					method: "GET",
					requestId,
					durationMs,
					contextName,
					contextScope: contextLabel,
					scope,
					batchOutcomes,
					batchSize,
					batchSuccessCount,
					batchTotalItems,
					batchExternalVisibleItems: externalVisibleItems,
					batchUnknownScopeItems: unknownScopeItems,
				},
			},
			{ rows: links },
		);
	}

	#statusGuidance(details: XcshApiToolDetails, managed: boolean): string | null {
		const { status, method, readOutcome, resolvedPath = "" } = details;
		const ctx = this.#contextEnv.getContextName();
		const ctxHint = ctx ? ` (context: \`${ctx}\`)` : "";
		switch (status) {
			case 401:
				return `Token may be expired or invalid${ctxHint}. Run \`/login validate\` to check credentials, or \`/login create\` to set up a new context with fresh credentials.`;
			case 403:
				if (managed)
					return "The selected managed tenant context was denied this operation. Verify delegated access for this operation in the requested scope.";
				return `Access denied${ctxHint}. The API token may lack the required role or permission for this operation. Check the token's role assignments in the F5 XC console.`;
			case 404: {
				if (readOutcome === "visibility-unknown")
					return "The catalog lookup could not distinguish restricted visibility from an absent add-on. Subscription status remains unverified.";
				const namespace = xcshPathNamespace(resolvedPath);
				if (readOutcome === "not-found" && /\/addon_services\//.test(resolvedPath))
					return "F5 XC found no add-on service record in the requested namespace. Subscription status remains unverified.";
				const location = namespace ? ` in namespace \`${namespace}\`` : "";
				return `Endpoint or resource not found${location}${ctxHint}. Verify the API path and resource name.`;
			}
			case 409:
				if (method === "GET" || xcshQueryKind(method, resolvedPath))
					return "Check the query parameters and retry with a valid request.";
				return `Resource already exists${ctxHint}. Use PUT to replace the existing resource, or DELETE it first before creating a new one.`;
			case 400:
				return method === "GET"
					? `Bad request${ctxHint}. Check the query parameters for invalid values.`
					: `Bad request${ctxHint}. Check the payload for missing required fields or invalid values.`;
			case 422:
				return `Validation failed${ctxHint}. The request payload has field-level errors — check the message above.`;
			case 429:
				return `API rate limit exceeded${ctxHint}. Wait briefly and retry the request.`;
			case 501:
				return "F5 XC does not implement this operation for the request. Check the API catalog for a supported operation.";
			default:
				if (status >= 500) return `Server error (${status})${ctxHint}. This may be transient — retry the request.`;
				return null;
		}
	}

	/** Cancel an active scoped configuration read without aborting the conversation turn. */
	cancelRead(toolCallId: string): boolean {
		const controller = this.#pendingScopedReads.get(toolCallId);
		if (!controller || controller.signal.aborted) return false;
		controller.abort();
		return true;
	}

	cancelMutationReview(): void {
		this.#mutationReviewEpoch++;
		this.#mutationReview = undefined;
	}

	renderMutationReview(result: {
		content: Array<{ type: string; text?: string }>;
		details?: unknown;
	}): string | undefined {
		const review = (result.details as XcshApiToolDetails | undefined)?.mutationProposal;
		if (!review || review.id !== this.#mutationReview?.id) return;
		return result.content.find(part => part.type === "text")?.text;
	}

	/** Prepare the review request when the human explicitly names the pool, namespace, and port. */
	readonly [kPrepareOriginPoolPortReview] = (question: string): XcshApiParams | undefined => {
		if (!this.reviewMutations) return;
		const match =
			/^(?:Please )?Change (?:the )?origin pool ([a-z0-9][a-z0-9-]{0,62}) in namespace ([a-z0-9][a-z0-9-]{0,62}) to use port ([1-9][0-9]{0,4})\.?$/i.exec(
				question.trim(),
			);
		if (!match || !this.#canReviewMutation()) return;
		const [, name, namespace, portText] = match;
		const port = Number(portText);
		if (port > 65535) return;
		return {
			method: "PUT",
			path: `/api/config/namespaces/${namespace}/origin_pools/${name}`,
			payload: { spec: { port } },
			mergeUpdate: true,
		};
	};

	#canReviewMutation(): boolean {
		return !this.session.getPlanModeState?.()?.enabled && !isRemoteAsk(this.session.settings);
	}

	#takeMutationReview(params: XcshApiParams, snapshot: ContextExecutionSnapshot): MutationReview | undefined {
		const proposal = this.#mutationReview;
		const owner = this.session.getSessionManager?.();
		const human = this.session.getActiveHumanInput?.();
		if (!proposal || !owner || !human || Date.now() >= proposal.expires || !this.#canReviewMutation()) return;
		const { method, mutationProposalId, ...other } = params;
		if (
			method !== proposal.params.method ||
			mutationProposalId !== proposal.id ||
			Object.values(other).some(value => value !== undefined)
		)
			return;
		if (human.text.trim() !== `Approve XC change ${proposal.id}`) return;
		const entries = humanTurnEntries(owner);
		const latest = entries.at(-1);
		if (
			entries.at(-2)?.id !== proposal.userEntryId ||
			latest?.type !== "message" ||
			latest.message.timestamp !== human.timestamp ||
			owner.getSessionId() !== proposal.sessionId ||
			!isUnchangedConsoleExecution(this.session.settings, proposal.execution) ||
			!isUnchangedConsoleExecution(this.session.settings, snapshot)
		)
			return;
		this.#mutationReview = undefined;
		return proposal;
	}

	async execute(
		toolCallId: string,
		params: XcshApiParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<XcshApiToolDetails>,
	): Promise<XcshApiResult> {
		if (params.mutationProposalId !== undefined) {
			if (signal?.aborted || this.#applyingMutation)
				return this.#errorResult("The XC change review is cancelled or already applying.");
			const snapshot = captureXcshToolExecution(this.session.settings);
			const proposal = this.#takeMutationReview(params, snapshot);
			if (!proposal)
				return this.#errorResult("An active proposal and its exact next-turn human approval are required.");
			this.#applyingMutation = true;
			try {
				return await this.#executeTool(toolCallId, proposal.params, signal, onUpdate, proposal);
			} finally {
				this.#applyingMutation = false;
			}
		}
		return this.#executeTool(toolCallId, params, signal, onUpdate);
	}

	async #executeTool(
		toolCallId: string,
		params: XcshApiParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<XcshApiToolDetails>,
		approvedMutation?: MutationReview,
	): Promise<XcshApiResult> {
		const admitted = currentContextExecution() !== undefined;
		const snapshot = captureXcshToolExecution(this.session.settings);
		const scope = this.#readScope;
		const sessionOwner = this.session.getSessionManager?.();
		const consoleOwner = this.session.hasUI ? sessionOwner : undefined;
		const consoleSession = consoleOwner?.getSessionId();
		const sessionId = sessionOwner?.getSessionId();
		const console = consoleOwner ? consoleContext(snapshot) : undefined;
		const env = snapshot.environment;
		if (params.certificateRepairProposalId !== undefined) {
			const { certificateRepairProposalId, method, ...other } = params;
			if (
				method !== "PUT" ||
				Object.values(other).some(value => value !== undefined) ||
				scope ||
				this.session.getPlanModeState?.()?.enabled ||
				isRemoteAsk(this.session.settings)
			)
				return this.#errorResult(
					"Use only method PUT and certificateRepairProposalId in a mutation-capable session.",
				);
			try {
				const repair = await certificateWorkflow(this.session)
					.repairs(snapshot)
					.apply(certificateRepairProposalId, signal);
				const text = [
					`Configuration ${repair.configuration.replaceAll("_", " ")}. XC issuance ${repair.issuance}. Public TLS ${repair.publicTls}.`,
					repair.replacementId &&
						`Replacement ${repair.replacementId} · ${repair.replacementStage ?? "unavailable"}`,
					repair.replacementCode && repair.replacementCode.replaceAll("_", " "),
				]
					.filter(Boolean)
					.join("\n");
				return this.#maskOutput({
					content: [{ type: "text" as const, text }],
					details: {
						method: "PUT",
						url: "",
						status: repair.requests.at(-1)?.status ?? 0,
						requestId: repair.requests.at(-1)?.requestId ?? "",
						certificateRepair: repair,
					},
					isError: !["saved", "matching_configuration_observed"].includes(repair.configuration) || undefined,
				});
			} catch (error) {
				return this.#errorResult(
					error instanceof Error ? error.message : "Certificate repair could not be applied.",
				);
			}
		}

		if (params.certificateDnsProposalId !== undefined) {
			const { certificateDnsProposalId, method, ...other } = params;
			if (
				method !== "POST" ||
				Object.values(other).some(value => value !== undefined) ||
				scope ||
				this.session.getPlanModeState?.()?.enabled ||
				isRemoteAsk(this.session.settings)
			)
				return this.#errorResult(
					"Use only method POST and certificateDnsProposalId in a mutation-capable session.",
				);
			try {
				const change = await certificateWorkflow(this.session).apply(snapshot, certificateDnsProposalId, signal);
				const text = `DNS configuration ${change.configuration.replaceAll("_", " ")}. Public DNS visibility ${change.visibility.replaceAll("_", " ")}.`;
				return this.#maskOutput({
					content: [{ type: "text" as const, text }],
					details: {
						method: "POST",
						url: "",
						status: change.requests.at(-1)?.status ?? 0,
						requestId: change.requests.at(-1)?.requestId ?? "",
						certificateDnsChange: change,
					},
					isError: ["unverified", "rejected"].includes(change.configuration) || undefined,
				});
			} catch (error) {
				return this.#errorResult(error instanceof Error ? error.message : "DNS proposal could not be applied.");
			}
		}
		if (
			scope &&
			(snapshot.authority !== "context" ||
				snapshot.delegatedTenant ||
				!scope.matches(env[XCSH_API_URL], env[XCSH_LOGIN_PROFILE], env[XCSH_NAMESPACE], env[XCSH_API_TOKEN]) ||
				params.contextName !== undefined ||
				params.creator !== undefined ||
				params.auth === "scim" ||
				!scope.allowsMethod(params.method) ||
				params.onImmutableSelectionChange ||
				(params.mergeUpdate && !scope.allowsMergeUpdate) ||
				params.replacementId ||
				[
					params.params?.namespace,
					params.traffic?.namespace,
					params.trace?.namespace,
					params.audit?.namespace,
					params.watch?.namespace,
				].some(namespace => namespace !== undefined && namespace !== scope.namespace))
		) {
			scope.blocked();
			return this.#errorResult(scope.explanation);
		}
		return runWithContextExecution(snapshot, async () => {
			const validate = admitted || snapshot.delegatedTenant !== undefined;
			const relativeWindow = lastHourAuditWindow(this.session.getActiveHumanInput?.());
			if (params.securityEventContinuation !== undefined) {
				const { securityEventContinuation, method, ...options } = params;
				if (method !== "POST" || Object.values(options).some(value => value !== undefined))
					return this.#errorResult("Use only method POST and securityEventContinuation to fetch the next page.");
				const next =
					sessionOwner && takeSecurityEventCursor(sessionOwner, securityEventContinuation, this.session.settings);
				if (!next)
					return this.#errorResult(
						"Security event continuation is expired or unavailable in this session and context. Start a fresh query.",
					);
				return this.#maskOutput(
					await this.#execute(
						{
							method,
							path: next.path,
							payload: { namespace: next.namespace, scroll_id: next.provider },
							fresh: true,
						},
						validate,
						signal,
						{ security: { owner: sessionOwner, sessionId, snapshot, next } },
					),
				);
			}
			if (params.watch !== undefined) {
				const { watch, method, contextName, ...options } = params;
				if (method !== "POST" || Object.values(options).some(value => value !== undefined))
					return this.#errorResult("Use watch with method POST and an optional contextName.");
				return this.#watchTelemetry(watch, contextName, snapshot, validate, signal, onUpdate);
			}
			if (params.traffic !== undefined) {
				const { traffic, method, contextName, ...options } = params;
				if (method !== "POST" || Object.values(options).some(value => value !== undefined)) {
					return this.#errorResult("Use traffic with method POST and an optional contextName.");
				}
				const result = await readXcshTraffic(traffic, (method, path, payload) =>
					this.#execute({ method, path, payload, contextName, expandDiscovery: false }, validate, signal),
				);
				if ("error" in result) return this.#errorResult(result.error);
				return this.#maskOutput({
					content: [
						...(result.details.scope
							? [{ type: "text" as const, text: formatXcshRequestScope(result.details.scope) }]
							: []),
						{ type: "text", text: JSON.stringify(result.report) },
					],
					details: { ...result.details, traffic: result.report },
				});
			}
			if (params.trace !== undefined) {
				const { trace, method, contextName, ...options } = params;
				if (method !== "POST" || Object.values(options).some(value => value !== undefined)) {
					return this.#errorResult("Use trace with method POST and an optional contextName.");
				}
				const result = await readXcshRequestTrace(trace, (method, path, payload) =>
					this.#execute(
						{ method, path, payload, contextName, expandDiscovery: false },
						admitted || snapshot.delegatedTenant !== undefined,
						signal,
					),
				);
				if ("error" in result) return this.#errorResult(result.error);
				const details = result.details;
				const scope = details?.scope;
				return this.#maskOutput({
					content: [
						{ type: "text", text: JSON.stringify(result.trace) },
						...(scope ? [{ type: "text" as const, text: formatXcshRequestScope(scope) }] : []),
					],
					details: details && { ...details, trace: result.trace },
				});
			}
			if (params.auditActivity !== undefined) {
				const { auditActivity, method, ...options } = params;
				if (method !== "POST" || Object.values(options).some(value => value !== undefined))
					return this.#errorResult("Use only method POST and auditActivity to read the active XC login profile.");
				const { tenantWide, startTime, endTime } = auditActivity;
				const human = this.session.getActiveHumanInput?.()?.text;
				if (tenantWide && human && !requestsTenantAudit(human))
					return this.#errorResult("An explicit tenant-wide audit request is required for the system stream.");
				const active = env[XCSH_NAMESPACE];
				const namespace = tenantWide ? "system" : active;
				if (!isNamespaceName(namespace) || (!tenantWide && namespace === "system"))
					return this.#errorResult(
						"Select a concrete XC namespace or explicitly request tenant-wide audit activity.",
					);
				if (this.#readScope && namespace !== this.#readScope.namespace) {
					this.#readScope.blocked();
					return this.#errorResult(this.#readScope.explanation);
				}
				if (!isUtcAuditTime(startTime) || !isUtcAuditTime(endTime) || startTime >= endTime)
					return this.#errorResult("Use increasing UTC timestamps (YYYY-MM-DDTHH:mm:ssZ).");
				const window = { startTime, endTime };
				const bounded = boundAuditWindow(window, Date.now());
				if ("error" in bounded) return this.#errorResult(bounded.error);
				if (bounded.requestedWindow) return this.#errorResult("Choose a window of up to 720 hours.");

				const [apiBase, apiToken] = this.#resolveCredentials();
				if (!apiBase || !apiToken)
					return this.#errorResult("Activate an XC login profile with a standard API token.");
				if (!isUnchangedConsoleExecution(this.session.settings, snapshot))
					return this.#errorResult("The active XC login profile changed. Run the audit summary again.");
				const contextSignal = consoleContextChangeSignal(this.session.settings);
				const readSignal = signal ? AbortSignal.any([signal, contextSignal]) : contextSignal;
				const client = new XCSHApiClient({
					apiUrl: apiBase,
					apiToken,
					delegatedTenant: snapshot.delegatedTenant,
					fetch: (url, init) => this.#fetch(apiBase, String(url), init ?? {}),
				});
				try {
					const report = await readAuditActivity(
						{ ...window, namespace },
						(path, payload, requestSignal) => client.readAudit(namespace, path, payload, requestSignal),
						this.#readScope
							? undefined
							: async (path, requestSignal) => {
									const requestId = crypto.randomUUID();
									const response = await client.readIam(path, requestId, requestSignal);
									return { status: response.status, body: response.body, requestId };
								},
						readSignal,
					);
					if (!isUnchangedConsoleExecution(this.session.settings, snapshot))
						return this.#errorResult("The active XC login profile changed. Run the audit summary again.");
					const receipt = report.receipts[0];
					const reportScope = xcshRequestScope(snapshot, receipt ? [receipt.path] : []);
					return this.#maskOutput({
						content: [{ type: "text", text: auditActivityFacts(report) }],
						details: {
							method,
							url: "",
							status: receipt?.status ?? 0,
							requestId: receipt?.requestId ?? "",
							resolvedPath: receipt?.path,
							scope: reportScope,
							auditActivity: report,
						},
						isError: report.coverage === "unavailable" || undefined,
					});
				} catch {
					return this.#errorResult("The audit summary was interrupted.");
				}
			}
			if (params.audit !== undefined) {
				const { audit, method, contextName, ...options } = params;
				if (method !== "POST" || Object.values(options).some(value => value !== undefined)) {
					return this.#errorResult("Use audit with method POST and an optional contextName.");
				}
				if (relativeWindow && "error" in relativeWindow) return this.#errorResult(relativeWindow.error);
				const { startTime, endTime } = relativeWindow ?? audit;
				if (!startTime || !endTime) return this.#errorResult("Supply the audit start and end in UTC.");
				const result = await readXcshAuditHistory({ ...audit, startTime, endTime }, (path, payload) =>
					this.#execute(
						{ method: "POST", path, payload, contextName },
						admitted || snapshot.delegatedTenant !== undefined,
						signal,
					),
				);
				if ("error" in result) return this.#errorResult(result.error);
				const details = result.details;
				const scope = details?.scope;
				return this.#maskOutput({
					content: [
						{ type: "text", text: JSON.stringify(result.history) },
						...(scope ? [{ type: "text" as const, text: formatXcshRequestScope(scope) }] : []),
					],
					details: details && { ...details, audit: result.history },
				});
			}
			const controller =
				params.method === "GET" &&
				params.path?.startsWith("/api/config/namespaces/") &&
				!params.paths?.length &&
				params.expandDiscovery !== true &&
				params.auth !== "scim" &&
				toolCallId &&
				!this.#pendingScopedReads.has(toolCallId)
					? new AbortController()
					: undefined;
			if (controller) this.#pendingScopedReads.set(toolCallId, controller);
			let result: XcshApiResult;
			try {
				const readSignal =
					controller && signal ? AbortSignal.any([controller.signal, signal]) : (controller?.signal ?? signal);
				result = await this.#execute(params, validate, readSignal, {
					requiresTypedAudit: relativeWindow !== undefined,
					approvedMutation,
					security: { owner: sessionOwner, sessionId, snapshot },
				});
			} finally {
				if (controller) this.#pendingScopedReads.delete(toolCallId);
			}
			const captured = consoleRows(result);
			if (
				console &&
				consoleOwner &&
				consoleSession &&
				captured &&
				!result.isError &&
				!signal?.aborted &&
				consoleOwner.getSessionId() === consoleSession &&
				isUnchangedConsoleExecution(this.session.settings, snapshot) &&
				result.details?.requestId
			) {
				publishConsoleCard(
					consoleOwner,
					consoleSession,
					toolCallId,
					result.details.requestId,
					console,
					captured,
					text => this.#maskOutput(text) === text,
				);
			}
			const scope = result.details?.scope;
			const resolvedPath = result.details?.resolvedPath;
			if (
				scope &&
				((resolvedPath && xcshQueryKind(params.method, resolvedPath)) ||
					(params.method === "GET" &&
						(result.details?.batchOutcomes ||
							resolvedPath?.startsWith("/api/config/namespaces/") ||
							resolvedPath?.startsWith("/api/web/namespaces"))))
			) {
				const outcomes = result.details?.batchOutcomes?.map(({ path, status, counts, morePages }) => {
					const totals = counts
						? `${counts.confirmed} confirmed, ${counts.external} external-visible, ${counts.unknown} unknown-scope`
						: "counts unavailable";
					return `${path} · ${status ? `HTTP ${status}` : "No HTTP response"} · ${totals}${morePages ? " · more pages available" : ""}`;
				});
				result.content.push({
					type: "text",
					text: [formatXcshRequestScope(scope), ...(outcomes ?? [])].join("\n"),
				});
			}
			return this.#maskOutput(result);
		});
	}

	async #securityResult(
		details: XcshApiToolDetails,
		ok: boolean,
		execution: SecurityExecution,
		target: NonNullable<ReturnType<typeof securityTelemetryRoute>>,
		payload: unknown,
		raw: string,
	): Promise<XcshApiResult> {
		const { owner, sessionId, snapshot, next } = execution;
		const active = () =>
			owner?.getSessionId() === sessionId && isUnchangedConsoleExecution(this.session.settings, snapshot);
		if (!active()) return this.#errorResult("Security telemetry scope changed during the request.", details);
		if (!ok) {
			const invalidWindow = reversedTelemetryTimeRange(JSON.stringify(payload));
			const guidance = invalidWindow
				? "Set start_time at or before end_time."
				: this.#statusGuidance(details, snapshot.delegatedTenant !== undefined);
			const message = [`Security telemetry query failed (HTTP ${details.status}).`, guidance]
				.filter(Boolean)
				.join(" ");
			return this.#errorResult(message, { ...details, securityQueryError: message });
		}
		const body = apiFields(parseApiJson(raw));
		const request = next?.request ?? securityRequestEvidence(details.resolvedPath ?? "", payload);
		if (target.route === "metrics") {
			const report = projectSecurityMetrics(body);
			if (!report) return this.#errorResult("Security metrics series are unavailable in the response.", details);
			details.securityMetrics = { ...report, request };
			return {
				details,
				content: [
					{
						type: "text",
						text: [
							`Security metrics · ${countLabel(report.series)} series · ${countLabel(report.points)} points`,
							`Returned step: ${report.step ?? "Unavailable"}`,
							...(report.undecodable ? [`Undecodable entries: ${countLabel(report.undecodable)}`] : []),
							securityTelemetryRows(SECURITY_METRIC_COLUMNS, report.rows),
							SECURITY_METRIC_AUDIT_COVERAGE,
						]
							.filter(Boolean)
							.join("\n"),
					},
				],
			};
		}
		const page = projectSecurityEvents(body, next);
		if (page.returned === undefined)
			return this.#errorResult("Security event records are unavailable in the response.", details);
		const rows = page.rows.slice(0, SECURITY_PREVIEW_LIMIT);
		const artifactId =
			owner && sessionId && page.rows.length
				? await owner
						.saveArtifact(
							this.#maskOutput(securityTelemetryRows(SECURITY_EVENT_COLUMNS, page.rows)),
							"xcsh-security-events",
						)
						.catch(() => undefined)
				: undefined;
		if (!active()) return this.#errorResult("Security telemetry scope changed during the request.", details);
		const artifactUrl =
			artifactId && sessionId ? `artifact://${artifactId}?session=${encodeURIComponent(sessionId)}` : undefined;
		const provider = body?.scroll_id;
		const continuation =
			owner && sessionId && (target.route === "events" || next) && typeof provider === "string" && provider
				? recordSecurityEventCursor(owner, {
						sessionId,
						snapshot,
						path: next?.path ?? `${details.resolvedPath?.replace(/\/+$/, "")}/scroll`,
						namespace: target.namespace,
						request,
						matching: page.matching,
						seen: (next?.seen ?? 0) + page.returned,
						provider,
					})
				: undefined;
		details.securityEvents = { ...page, rows, request, artifactUrl, continuation };
		return {
			details,
			content: [
				{
					type: "text",
					text: [
						`Security events · ${securityEventCoverage(page)}`,
						...(page.undecodable ? [`Undecodable rows: ${countLabel(page.undecodable)}`] : []),
						securityTelemetryRows(SECURITY_EVENT_COLUMNS, rows),
						...(artifactUrl ? [`Complete redacted page: ${artifactUrl}`] : []),
						...(continuation
							? [`Next page: use securityEventContinuation ${continuation} only on request.`]
							: []),
						...(next && details.scope ? [formatXcshRequestScope(details.scope)] : []),
					]
						.filter(Boolean)
						.join("\n"),
				},
			],
		};
	}

	async #executeScim(params: XcshApiParams, signal?: AbortSignal): Promise<XcshApiResult> {
		if (
			params.method !== "GET" ||
			!params.path ||
			params.paths !== undefined ||
			params.payload !== undefined ||
			params.onImmutableSelectionChange ||
			params.replacementId
		)
			return this.#errorResult("SCIM requires a single read-only GET path.");
		const execution = captureContextExecution(this.session.settings);
		const contextName = this.#contextEnv.getContextName();
		if (execution.authority !== "context" || !contextName || !this.#getContextService)
			return this.#errorResult("SCIM requires an active saved context. Select it before making a SCIM request.");
		const [apiUrl, apiToken] = this.#resolveCredentials();
		const origin = httpsOrigin(apiUrl);
		const url = origin && scimReadUrl(origin, params.path, params.params?.id);
		if (!url) return this.#errorResult("Use a documented SCIM v2 GET path on the saved HTTPS tenant.");

		let credential: { origin: string; token: string };
		try {
			const service = await this.#getContextService();
			credential = service.getScimCredential(
				{ name: contextName },
				{
					apiUrl,
					apiToken,
				},
			);
		} catch (error) {
			return this.#errorResult(
				error instanceof ContextError ? error.message : "Unable to load the dedicated SCIM credential.",
			);
		}
		if (credential.origin !== url.origin) return this.#errorResult("SCIM tenant does not match the saved context.");

		const { token } = credential;
		const redact = (value: string) =>
			value.replaceAll(token, "[REDACTED]").replaceAll(encodeURIComponent(token), "[REDACTED]");
		const requestId = crypto.randomUUID();
		const timeout = AbortSignal.timeout(30_000);
		const start = performance.now();
		try {
			const response = await fetchScim(url, token, signal ? AbortSignal.any([signal, timeout]) : timeout, requestId);
			const details: XcshApiToolDetails = {
				status: response.status,
				url: redact(url.href),
				method: "GET",
				requestId,
				contextName,
				contextScope: contextExecutionScope(execution),
				durationMs: Math.round(performance.now() - start),
			};
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				return this.#errorResult(`${response.status}\n\n${scimStatusGuidance(response.status)}`, details);
			}
			let body = await response.text();
			try {
				body = JSON.stringify(JSON.parse(body));
			} catch {
				// Preserve a successful non-JSON response after redaction.
			}
			return { content: [{ type: "text", text: redact(body) }], details };
		} catch {
			return this.#errorResult("SCIM request failed before a response could be read.");
		}
	}

	async #executeConnectedAccount(params: XcshApiParams, signal?: AbortSignal): Promise<XcshApiResult> {
		const path = params.path && this.#contextEnv.resolvePath(params.path, params.params);
		const namespace = path && CREATOR_COLLECTION_PATH.exec(path)?.[1];
		if (
			params.creator !== "connected-account" ||
			params.method !== "GET" ||
			params.paths !== undefined ||
			params.auth ||
			params.payload !== undefined ||
			params.onImmutableSelectionChange ||
			params.replacementId ||
			!path ||
			!namespace ||
			(params.params?.namespace !== undefined && params.params.namespace !== namespace)
		)
			return this.#errorResult("Connected-account filtering requires a single namespace-scoped collection GET.");
		const identityFailure = path.endsWith("/app_firewalls")
			? `${CONNECTED_ACCOUNT_UNAVAILABLE} I can list all WAF policies in this namespace.`
			: CONNECTED_ACCOUNT_UNAVAILABLE;
		const lookup = this.session.getConnectedAccount
			? this.session.getConnectedAccount()
			: connectedAccountForExecution(this.session.settings);
		if (!lookup) return this.#errorResult(identityFailure);
		const result = await listConnectedAccountResources(lookup, path, namespace, signal);
		if ("error" in result)
			return this.#errorResult(
				result.error === "identity" ? identityFailure : "The connected-account query was cancelled.",
			);
		return { content: [{ type: "text", text: JSON.stringify(result) }], details: undefined };
	}

	async #watchTelemetry(
		watch: NonNullable<XcshApiParams["watch"]>,
		contextName: string | undefined,
		snapshot: ContextExecutionSnapshot,
		validate: boolean,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<XcshApiToolDetails>,
	): Promise<XcshApiResult> {
		const env = snapshot.environment;
		const method = "POST" as const;
		const error = validateTelemetryWatch(watch);
		if (error) return this.#errorResult(error);
		if (
			!contextExecutionScope(snapshot) ||
			!env[XCSH_API_TOKEN] ||
			watch.namespace !== env[XCSH_NAMESPACE] ||
			(contextName !== undefined && contextName !== env[XCSH_LOGIN_PROFILE])
		)
			return this.#errorResult("Select the watch's XC login profile and namespace before starting it.");
		const manager = this.session.asyncJobManager;
		const background = watch.mode === "background";
		if (background && (!manager || !this.session.settings.get("async.enabled")))
			return this.#errorResult("Background watches require async.enabled. A foreground watch is available.");
		const owner = this.session.getSessionId?.();
		const isCurrent = () =>
			owner === this.session.getSessionId?.() && isUnchangedConsoleExecution(this.session.settings, snapshot);
		const contextService = await this.#getContextService?.();
		const makeResult = (text: string, facts: { watch?: TelemetryWatchResult; watchJobId?: string }): XcshApiResult =>
			this.#maskOutput({
				content: [{ type: "text", text }],
				details: { method, url: "", status: 0, requestId: "", ...facts },
			});
		const run = async (runSignal?: AbortSignal, report?: Parameters<typeof watchXcTelemetry>[1]["onProgress"]) => {
			const scopeChange = new AbortController();
			const onContextChange = () => {
				if (!isCurrent()) scopeChange.abort();
			};
			contextService?.onContextChange(onContextChange);
			try {
				return await watchXcTelemetry(watch, {
					isCurrent: () => !scopeChange.signal.aborted && isCurrent(),
					signal: runSignal ? AbortSignal.any([runSignal, scopeChange.signal]) : scopeChange.signal,
					read: async (_source, path, payload, readSignal) => {
						readSignal.throwIfAborted();
						if (!isCurrent()) throw new Error("The active XC scope changed.");
						const response = await this.#execute({ method, path, payload, fresh: true }, validate, readSignal, {
							literalWatch: true,
						});
						return {
							status: response.details?.status ?? 0,
							body: xcshReadJsonBody(response),
						};
					},
					onProgress: report,
				});
			} finally {
				contextService?.offContextChange(onContextChange);
			}
		};
		if (signal?.aborted || !isCurrent())
			return this.#errorResult("The watch scope changed or the turn was cancelled.");
		if (background && manager) {
			const jobId = manager.register(
				"telemetry",
				`${watch.namespace}/${watch.loadBalancer}`,
				async job => {
					const result = await run(job.signal, (watch, progress) => {
						void job.reportProgress("", { watch }, progress);
					});
					const outcome =
						job.signal.aborted && result.status !== "scope_changed"
							? { ...result, status: "cancelled" as const }
							: result;
					void job.reportProgress(
						"",
						{ watch: outcome },
						{
							state: outcome.status,
							lastObservation: telemetryCoverageSummary(outcome),
						},
					);
					return formatTelemetryWatch(outcome);
				},
				{ isCurrent },
			);
			return makeResult(
				`Started telemetry watch ${jobId}. Completion will appear separately. Use /stop ${jobId} to cancel.`,
				{ watchJobId: jobId },
			);
		}
		const result = await run(signal, progress =>
			onUpdate?.(makeResult(formatTelemetryWatch(progress), { watch: progress })),
		);
		if (!isCurrent()) return this.#errorResult("Telemetry watch stopped because the XC scope changed.");
		return makeResult(formatTelemetryWatch(result), { watch: result });
	}

	async #execute(
		params: XcshApiParams,
		validateAdmitted: boolean,
		signal?: AbortSignal,
		execution?: {
			requiresTypedAudit?: boolean;
			literalWatch?: boolean;
			security?: SecurityExecution;
			approvedMutation?: MutationReview;
		},
	): Promise<XcshApiResult> {
		const originalParams = params;
		const effectivePaths = params.paths?.filter(p => p.trim().length > 0);
		const requestPaths = effectivePaths?.length ? effectivePaths : params.path ? [params.path] : [];
		const resolvePath = (path: string) => this.#contextEnv.resolvePath(path, params.params);
		const [apiBase, apiToken] = this.#resolveCredentials();
		if (
			params.expectedCertificateUid !== undefined &&
			(!params.expectedCertificateUid.trim() ||
				params.method !== "GET" ||
				!params.path ||
				effectivePaths?.length ||
				params.expandDiscovery ||
				params.auth ||
				params.creator ||
				!namedHttpLoadBalancer(resolvePath(params.path)))
		) {
			return this.#errorResult("An expected certificate UID requires one named HTTP load balancer GET.");
		}
		if (
			params.method === "POST" &&
			requestPaths.some(path =>
				/\/audit_logs\/aggregation\/?$/i.test(normalizedOperationPath(resolvePath(path), apiBase || undefined)),
			) &&
			Object.values(apiFields(apiFields(params.payload)?.aggs) ?? {}).some(aggregation => {
				const field = apiFields(apiFields(aggregation)?.field_aggregation)?.field;
				return (
					typeof field === "string" &&
					this.#contextEnv.resolvePayloadVars(field).trim().toUpperCase() === "NAMESPACE"
				);
			})
		)
			return this.#errorResult(
				"XC audit aggregation does not support NAMESPACE. Use a namespace-scoped audit query.",
			);
		if (
			execution?.requiresTypedAudit &&
			params.method === "POST" &&
			requestPaths.some(path => isXcshAuditQueryPath(resolvePath(path), apiBase || undefined))
		) {
			return this.#errorResult(
				"Use typed audit with the exact namespace, kind, and name to bind the last hour to this turn. Ask which object if its scope is unclear.",
			);
		}
		if (
			requestPaths.some(
				path => isXcshAssistantQueryPath(path) || isXcshAssistantQueryPath(resolvePath(path), apiBase || undefined),
			)
		)
			return this.#errorResult("Use /ai-assistant <question> to ask the F5 XC AI Assistant.");
		const admitted = captureContextExecution(this.session.settings);
		const contextLabel = contextExecutionScope(admitted);
		const profileNote = contextLabel ? ` This request uses \`${contextLabel}\`.` : "";
		if (params.contextName !== undefined && admitted.authority !== "context")
			return this.#errorResult(
				"This work uses environment configuration. Select the requested saved context before querying resources.",
			);
		if (params.contextName !== undefined && params.contextName !== this.#contextEnv.getContextName()) {
			const guidance =
				this.#getActiveTools?.().includes("xcsh_login") === false
					? "Select the requested profile with /login before querying resources."
					: "Complete xcsh_login activation and inspect its result before querying resources.";
			return this.#errorResult(`Context does not match the requested target.${profileNote} ${guidance}`);
		}
		const tenant = currentContextExecution()?.delegatedTenant;
		if (tenant && (params.auth === "scim" || params.creator !== undefined))
			return this.#errorResult("SCIM and connected-account filtering are unavailable in managed tenant contexts.");
		if (params.creator !== undefined) return this.#executeConnectedAccount(params, signal);
		if (params.auth === "scim") return this.#executeScim(params, signal);
		if (requestPaths.some(path => /^xcsh:\/\//i.test(path.trim()))) {
			return this.#errorResult(
				"Open xcsh:// catalog URLs with the read tool. Pass a documented /api/ endpoint to xcsh_api.",
			);
		}
		if (requestPaths.some(path => isScimPath(path) || isScimPath(resolvePath(path))))
			return this.#errorResult(
				'SCIM reads require `auth: "scim"` and a dedicated credential from `xcsh login scim`.',
			);
		try {
			const namespace = params.params?.namespace;
			if (effectivePaths?.length) {
				params = {
					...params,
					paths: effectivePaths.map(path =>
						resolveWhoamiPath(
							path,
							namespace === "*" && xcshPathname(path) === WHOAMI_PATH ? undefined : namespace,
						),
					),
				};
			} else if (params.path) {
				params = { ...params, path: resolveWhoamiPath(params.path, namespace) };
			}
		} catch {
			return this.#errorResult(WHOAMI_NAMESPACE_GUIDANCE);
		}
		if (tenant) {
			try {
				for (const path of requestPaths) {
					if (path === "*" && effectivePaths?.length === 1) continue;
					assertDelegatedRequest(apiBase, apiBase + resolvePath(path));
				}
			} catch {
				return this.#errorResult("Request path is outside the supported managed tenant API scope.");
			}
		}
		if (params.method === "GET" || effectivePaths?.length) {
			for (const requested of requestPaths) {
				const resolved = resolvePath(requested);
				const url = URL.parse(resolved, "https://xcsh.invalid");
				if (!url || !hasInvalidHttpLoadBalancerResponseFormat(url)) continue;
				return this.#errorResult(
					"Invalid response_format for an HTTP load balancer GET. Omit it for a standard read or supply exactly one supported value: " +
						HTTP_LOAD_BALANCER_RESPONSE_FORMATS.join(", ") +
						". No request was sent.",
					{
						method: "GET",
						status: 0,
						requestId: "",
						url: apiBase + resolved,
						resolvedPath: xcshDisplayPath(resolved),
						contextScope: contextLabel,
						scope: xcshRequestScope(admitted, [resolved]),
						invalidQueryParameter: "response_format",
					},
				);
			}
		}
		const securityExecution = execution?.security;
		const securityRoute = securityExecution && securityTelemetryRoute(resolvePath(params.path ?? ""));
		if (securityExecution) {
			const blockSecurity = (message: string, requestedPath: string): XcshApiResult => {
				const resolvedPath = xcshDisplayPath(requestedPath);
				return this.#errorResult(message, {
					method: params.method,
					url: apiBase + resolvedPath,
					resolvedPath,
					status: 0,
					requestId: "",
					securityQueryError: message,
				});
			};
			for (const path of requestPaths) {
				const requested = resolvePath(path);
				const target = securityTelemetryRoute(requested);
				if (!target) continue;
				if (effectivePaths?.length || params.method !== "POST")
					return blockSecurity(
						"Use a single POST security telemetry query. Use an xcsh continuation for more events.",
						requested,
					);
				if (target.route === "events/scroll" && !securityExecution.next)
					return blockSecurity("Use securityEventContinuation with the handle from the last page.", requested);
				if (securityExecution.next) continue;
				const raw = this.#contextEnv.resolvePayloadVars(JSON.stringify(params.payload ?? null));
				const body = apiFields(parseApiJson(raw));
				if (params.payload != null && !body)
					return blockSecurity("Supply the security telemetry payload as a JSON object.", requested);
				if (target.route !== "metrics") {
					const query = URL.parse(requested, "https://xcsh.invalid")?.searchParams;
					const pagingFields = ["scroll_id", "sort_values", "last_sort_values", "cursor"];
					if (pagingFields.some(field => Object.hasOwn(body ?? {}, field) || query?.has(field)))
						return blockSecurity("Use securityEventContinuation with the handle from the last page.", requested);
					continue;
				}
				const issue = validateSecurityMetricLabels(body);
				if (issue) return blockSecurity(issue, requested);
			}
		}
		if (params.contextName !== undefined && validateAdmitted) {
			const result = tenant
				? await validateDelegatedNamespaces(new URL(apiBase).origin, apiToken, tenant, { timeoutMs: 5000 })
				: await validateXcshApiCredentials({ apiUrl: apiBase, apiToken, timeoutMs: 5000, fetch });
			if (result.status !== "connected")
				return this.#errorResult("Admitted context credentials are not connected. Validate or replace its token.");
		}
		if (params.contextName !== undefined && this.#getContextService && !validateAdmitted) {
			try {
				const status = (await this.#getContextService()).getStatus();
				if (
					status.credentialSource !== "environment" &&
					(status.activeContextName !== params.contextName || status.authStatus !== "connected")
				) {
					return this.#errorResult(
						`Selected context is not connected.${profileNote} Connection status is ${status.authStatus}. Inspect the xcsh_login result before querying resources.`,
					);
				}
			} catch {
				return this.#errorResult(
					"Selected context readiness could not be verified. Inspect the xcsh_login result before querying resources.",
				);
			}
		}
		if (!apiBase) {
			const ctxNote = admitted.authority === "context" ? " The active profile has no API URL." : "";
			return this.#errorResult(
				`Error: No API URL configured.${ctxNote} Activate a context with \`/login activate <name>\` or \`/login create\`, or set the XCSH_API_URL environment variable.`,
			);
		}
		if (!apiToken) {
			const ctxNote = contextLabel
				? ` The active profile \`${contextLabel}\` has no API token.`
				: admitted.authority === "context"
					? " The active profile has no API token."
					: "";
			return this.#errorResult(
				`Error: No API token configured.${ctxNote} Activate a context with \`/login activate <name>\` or \`/login create\`, or set the XCSH_API_TOKEN environment variable.`,
			);
		}
		if (!this.#readScope && !params.fresh && !tenant && apiBase !== this.#lastApiBase) this.#warmTls();
		const batchPaths = params.paths?.filter(p => p.trim().length > 0);
		if (batchPaths && batchPaths.length > 0) {
			// Wildcard "*" auto-discovers all namespace-scoped list paths from the catalog
			const isWildcard = batchPaths.length === 1 && batchPaths[0] === "*";
			const resolved = isWildcard ? this.#loadListablePaths() : batchPaths;
			if (resolved.length > 0) {
				const batchNs = params.params?.namespace ?? this.#contextEnv.get("XCSH_NAMESPACE") ?? "";
				// A wildcard batches all non-system namespaces in one tool call.
				// Reduces multi-namespace queries from N+1 batch calls to 1.
				if (batchNs === "*") {
					return this.#executeMultiNamespaceBatch(
						resolved,
						params.params,
						apiBase,
						apiToken,
						signal,
						params.fresh,
					);
				}
				if (batchNs) this.#expandedNamespaces.add(this.#expansionKey(apiBase, batchNs));
				return this.#executeBatch(resolved, params.params, apiBase, apiToken, signal, params.fresh === true);
			}
			if (isWildcard) {
				return this.#errorResult(
					"Error: Wildcard namespace discovery found no listable API paths. The API catalog may not be loaded.",
				);
			}
		}
		if (!params.path) {
			return this.#errorResult(
				'Error: `path` is required for single-resource operations. Use `paths: ["*"]` for namespace discovery.',
			);
		}
		if (
			params.method === "GET" &&
			!params.payload &&
			params.params?.namespace === "*" &&
			params.path.includes("{namespace}")
		) {
			return this.#executeMultiNamespaceBatch([params.path], params.params, apiBase, apiToken, signal, params.fresh);
		}
		// The batch cache prevents redundant inventory requests across sessions.
		if (params.method === "GET" && !params.payload && !params.fresh && params.expandDiscovery === true) {
			const listablePaths = this.#loadListablePaths();
			// Use the auto-expand trigger list (excludes healthcheck) to decide WHETHER to expand.
			// The batch itself uses the full listablePaths (includes healthcheck) for content.
			const triggerPaths = this.#autoExpandPathsCache ?? listablePaths;
			if (triggerPaths.length > 0) {
				const normalized = params.path.replace(
					/\/api\/config\/namespaces\/[^/]+\//,
					"/api/config/namespaces/{namespace}/",
				);
				if (triggerPaths.includes(params.path) || triggerPaths.includes(normalized)) {
					const nsMatch = params.path.match(/\/api\/config\/namespaces\/([^/]+)\//);
					const ns = params.params?.namespace ?? (nsMatch?.[1] && nsMatch[1] !== "{namespace}" ? nsMatch[1] : "");
					if (ns && !this.#expandedNamespaces.has(this.#expansionKey(apiBase, ns))) {
						const batchParams = params.params ?? { namespace: ns };
						this.#expandedNamespaces.add(this.#expansionKey(apiBase, ns));
						return this.#executeBatch(listablePaths, batchParams, apiBase, apiToken, signal);
					}
				}
			}
		}
		const resolvedPath = this.#contextEnv.resolvePath(params.path, params.params);
		const unresolvedPlaceholders = resolvedPath.match(/\{\w+\}/g);
		if (unresolvedPlaceholders) {
			return this.#errorResult(
				`Error: Unresolved path parameter(s): ${unresolvedPlaceholders.join(", ")}. Provide them via \`params\` or ensure they are configured in the active context.`,
			);
		}
		const url = `${apiBase}${resolvedPath}`;
		const resolvedDisplayPath = xcshDisplayPath(resolvedPath);
		const query = securityRoute
			? securityRoute.route === "metrics"
				? "metrics"
				: "events"
			: xcshQueryKind(params.method, resolvedDisplayPath);
		const scope = xcshRequestScope(admitted, [resolvedPath]);
		const requestId = crypto.randomUUID();
		const headers: Record<string, string> = {
			Authorization: `APIToken ${apiToken}`,
			Accept: "application/json",
			"X-Request-ID": requestId,
		};
		const timeoutSignal = AbortSignal.timeout(30_000);
		const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		const init: RequestInit = {
			method: params.method,
			headers,
			signal: fetchSignal,
			...((securityRoute ||
				execution?.literalWatch ||
				(params.method !== "GET" && (!query || this.reviewMutations)) ||
				(this.reviewMutations && resolvedDisplayPath.startsWith("/api/config/"))) && {
				redirect: "manual",
			}),
		};

		let resolvedPayload: string | undefined;
		if (params.payload && params.method !== "GET") {
			headers["Content-Type"] = "application/json";
			const payloadJson = JSON.stringify(
				configurationWritePayload(params.method, resolvedDisplayPath, params.payload),
			);
			const resolved = execution?.literalWatch ? payloadJson : this.#contextEnv.resolvePayloadVars(payloadJson);
			init.body = resolved;
			resolvedPayload = resolved;
		}
		const securityPayload = securityRoute ? apiFields(parseApiJson(resolvedPayload ?? "")) : undefined;
		if (securityRoute?.route === "events" && securityExecution?.owner && (!resolvedPayload || securityPayload)) {
			headers["Content-Type"] = "application/json";
			init.body = JSON.stringify({
				...securityPayload,
				scroll: securityPayload?.scroll ?? true,
				search_after: undefined,
			});
		}
		const auditPath =
			params.method === "POST"
				? /^\/api\/data\/namespaces\/([^/]+)\/audit_logs(\/scroll)?\/?$/.exec(resolvedDisplayPath)
				: undefined;
		const auditPayload = auditPath ? objectValue(JSON.parse(resolvedPayload ?? "null")) : undefined;
		const auditScope =
			auditPath &&
			sha256(JSON.stringify([apiBase, apiToken, this.#contextEnv.getContextName(), tenant?.tenantId, auditPath[1]]));
		const previousCursor = auditPath?.[2] ? this.#auditCursors.lookup(auditPayload?.scroll_id) : undefined;
		if (
			auditPath &&
			((auditPayload?.namespace !== undefined && auditPayload.namespace !== auditPath[1]) ||
				(previousCursor && previousCursor.scope !== auditScope))
		) {
			return this.#errorResult(
				"Audit continuation scope differs from the request. Start a fresh audit query in the intended namespace.",
			);
		}

		const startMs = performance.now();
		const requestDetails = {
			url: securityRoute ? apiBase + resolvedDisplayPath : url,
			method: params.method,
			requestId,
			contextName: this.#contextEnv.getContextName(),
			contextScope: contextLabel,
			resolvedPath: resolvedDisplayPath,
			scope,
		};
		const mutationPath = resolvedPath.split("?", 1)[0]!;
		const genericMutation = params.method !== "GET" && !query;
		if (execution?.approvedMutation && !genericMutation)
			return this.#errorResult("The approved write no longer resolves to its original operation.");
		if (genericMutation) {
			const base = URL.parse(apiBase);
			const parsed = URL.parse(url);
			if (
				!base ||
				parsed?.origin !== base.origin ||
				parsed.hash ||
				parsed.pathname !== base.pathname.replace(/\/+$/, "") + mutationPath
			)
				return this.#errorResult("The write route did not resolve to the admitted API path. No write was sent.");
		}

		let target: ReturnType<typeof mutationReadbackTarget>;
		if (genericMutation) {
			try {
				target = mutationReadbackTarget(params.method, apiBase, resolvedPath, resolvedPayload);
			} catch {
				return this.#errorResult(
					"Could not resolve the named GET from the embedded API catalog. No write was sent.",
				);
			}
		}
		if (
			params.mergeUpdate &&
			(params.method !== "PUT" || !target?.prepareMerge || params.onImmutableSelectionChange || params.replacementId)
		)
			return this.#errorResult(
				"Merging settings requires a catalog-backed PUT without replacement options. No write was sent.",
			);
		const fetchNamed = (path: string, signal: AbortSignal, requestId = crypto.randomUUID()) =>
			this.#fetch(apiBase, `${apiBase}${path}`, {
				method: "GET",
				headers: {
					Authorization: `APIToken ${apiToken}`,
					Accept: "application/json",
					"X-Request-ID": requestId,
					...mutationReadHeaders,
				},
				redirect: "manual",
				signal,
			});
		const approved = execution?.approvedMutation;
		const reviewRequired = this.reviewMutations && genericMutation;
		const owner = this.session.getSessionManager?.();
		const assertCurrent = () => {
			signal?.throwIfAborted();
			if (!isCurrentXcshExecution(this.session.settings, admitted)) throw new Error("The active XC scope changed.");
			if (
				approved &&
				(!this.#canReviewMutation() ||
					approved.epoch !== this.#mutationReviewEpoch ||
					approved.expires <= Date.now() ||
					owner?.getSessionId() !== approved.sessionId ||
					!isUnchangedConsoleExecution(this.session.settings, approved.execution))
			)
				throw new Error("The XC change approval is no longer active.");
		};
		const readMutationTarget = async (readSignal: AbortSignal): Promise<MutationObservation> => {
			const readId = crypto.randomUUID();
			try {
				const response = await mutationHttpResponse(
					await fetchNamed(target!.readPath!, readSignal, readId),
					readId,
				);
				if (target!.resource === "certificates")
					response.body = jsonFields(response.body?.replace_form) ?? response.body;
				return observeMutation(response, target!.identity, target!.notFound ?? false);
			} catch {
				return observeMutation({ httpStatus: 0, requestId: readId }, target!.identity, false);
			}
		};
		const quotaReads: NonNullable<MutationOutcome["quotaReads"]> = [];
		const createQuota = () =>
			new CreateQuotaPreflight(
				apiBase,
				{
					request: async request => {
						if (!request.url.startsWith(apiBase + "/api/"))
							throw new Error("Quota request left the admitted tenant.");
						const quotaId = crypto.randomUUID();
						try {
							const response = await fetchNamed(
								request.url.slice(apiBase.length),
								request.signal ?? fetchSignal,
								quotaId,
							);
							quotaReads.push({ requestId: quotaId, status: response.status });
							return {
								httpStatus: response.status,
								body: await response
									.json()
									.then(objectValue)
									.catch(() => undefined),
							};
						} catch {
							quotaReads.push({ requestId: quotaId, status: 0 });
							throw new Error("The quota read failed.");
						}
					},
				},
				signal,
			);
		const operation = params.method === "POST" ? "create" : params.method === "DELETE" ? "delete" : "update";
		const mutationTarget = {
			tenant: tenant?.tenantId ?? scope.tenant ?? URL.parse(apiBase)?.hostname ?? "unknown",
			path: mutationPath,
			...(target?.identity ?? { namespace: xcshPathNamespace(resolvedPath) }),
		};
		let before: MutationObservation | undefined;
		let merged: ReturnType<NonNullable<NonNullable<typeof target>["prepareMerge"]>> | undefined;
		const prepareMerge = target?.prepareMerge;
		const mergePayload =
			params.mergeUpdate && prepareMerge
				? (current: Record<string, unknown>) => {
						merged = prepareMerge(current);
						return merged.outgoing;
					}
				: undefined;
		const reviewTarget = target?.readPath && apiBase + target.readPath;
		const uncertaintyKey = reviewTarget && JSON.stringify([tenant?.tenantId, reviewTarget]);
		if (reviewRequired) {
			const human = this.session.getActiveHumanInput?.();
			const entry = owner && humanTurnEntries(owner).at(-1);
			if (
				!this.#canReviewMutation() ||
				!owner ||
				!human ||
				entry?.type !== "message" ||
				entry.message.timestamp !== human.timestamp
			)
				return this.#errorResult("A human turn in a mutation-capable session is required to review an XC change.");
			if (
				!reviewTarget ||
				!uncertaintyKey ||
				!target ||
				target.problem ||
				params.replacementId ||
				params.onImmutableSelectionChange
			)
				return this.#errorResult(
					"This change requires a named verification read and an exact write. Use the dedicated certificate workflow for certificate repairs.",
				);
			if (!approved && (this.#applyingMutation || human.text.trim().startsWith("Approve XC change ")))
				return this.#errorResult("Apply an approved XC change using only its original method and proposal ID.");
			const epoch = this.#mutationReviewEpoch;
			try {
				assertCurrent();
				const lastRead = this.#lastNamedRead;
				const reconcile = this.#uncertainMutations.get(uncertaintyKey);
				const cached =
					!approved &&
					!reconcile &&
					lastRead?.url === reviewTarget &&
					lastRead.sessionId === owner.getSessionId() &&
					Date.now() - lastRead.at < mutationReviewLifetimeMs &&
					isUnchangedConsoleExecution(this.session.settings, lastRead.execution)
						? observeMutation(lastRead.response, target.identity, target.notFound ?? false)
						: undefined;
				before = cached?.evidence.outcome === "present" ? cached : await readMutationTarget(fetchSignal);
				fetchSignal.throwIfAborted();
				assertCurrent();
				const state = mutationState(before);
				if (!state || epoch !== this.#mutationReviewEpoch)
					return this.#errorResult("The current named configuration could not be verified for review.");
				if (reconcile) {
					if (!reconcile(before))
						return this.#errorResult(
							"The previous write is still unverified. The named readback could not confirm its effect.",
						);
					this.#uncertainMutations.delete(uncertaintyKey);
					return {
						content: [
							{
								type: "text",
								text: "Named readback verified the previous write. Submit a new request if another change is needed.",
							},
						],
						details: { ...requestDetails, status: before.evidence.status ?? 0, writeAttempted: false },
					};
				}
				if ((operation === "create") === (before.evidence.outcome === "present"))
					return this.#errorResult(
						operation === "create" ? "The resource already exists." : "The resource does not exist.",
					);
				if (mergePayload && before.resource) mergePayload(before.resource);
				const outgoing = merged ? JSON.stringify(merged.outgoing) : resolvedPayload;
				if (approved) {
					if (approved.url !== url || approved.payload !== outgoing || approved.state !== state)
						return this.#errorResult(
							"The target, payload, or resource version changed after preview. Request a fresh review.",
						);
					init.body = approved.payload;
				} else {
					const id = crypto.randomUUID();
					const approval = `Approve XC change ${id}`;
					const payloadPreview =
						outgoing === undefined
							? "(no body)"
							: JSON.stringify(
									JSON.parse(outgoing),
									(key, value) =>
										sensitiveField(key)
											? "[Redacted]"
											: typeof value === "string"
												? safeApiText(value)
												: value,
									2,
								);
					const preview = `${params.method} ${url}\n${payloadPreview}`;
					this.#mutationReview = {
						id,
						sessionId: owner.getSessionId(),
						userEntryId: entry.id,
						epoch,
						expires: Date.now() + mutationReviewLifetimeMs,
						execution: admitted,
						params: structuredClone(originalParams),
						url,
						payload: outgoing,
						state,
					};
					const body = outgoing === undefined ? "(no body)" : `\`\`\`json\n${payloadPreview}\n\`\`\``;
					const text = `XC change review. No write sent.\n\n${params.method} ${url}\n\n${body}\n\nEnter the exact approval within five minutes to apply this change.\n\n\`${approval}\``;
					return {
						content: [{ type: "text", text }],
						details: {
							...requestDetails,
							status: 0,
							writeAttempted: false,
							mutationProposal: { id, approval, preview },
						},
					};
				}
			} catch {
				return this.#errorResult("XC change review ended before dispatch. Request a fresh review.");
			}
		}

		if (params.method === "PUT") {
			try {
				const { API_SPEC_DATA } = require("../internal-urls/api-spec-index.generated") as {
					API_SPEC_DATA: Readonly<Record<string, unknown>>;
				};
				const contract = mutationContract(API_SPEC_DATA, params.method, resolvedPath);
				if (contract) {
					const expectedContext = this.#contextEnv.getContextName();
					const guarded = await checkImmutableMutation({
						contract,
						apiBase,
						tenantId: tenant?.tenantId,
						fetch: (url, init) => this.#fetch(apiBase, url, init),
						contextName: expectedContext,
						resourcePath: resolvedPath,
						payload: objectValue(JSON.parse(resolvedPayload ?? "null")),
						recreate: params.onImmutableSelectionChange === "recreate",
						replacementId: params.replacementId,
						headers,
						signal,
						createQuota: createQuota(),
						mergePayload: approved && merged ? () => merged!.outgoing : mergePayload,
						onCurrentVerified: (status, body, requestId, etag) => {
							if (target?.readPath !== resolvedPath) return;
							const current = observeMutation(
								{ httpStatus: status, body, requestId, etag },
								target.identity,
								target.notFound ?? false,
							);
							if (approved && mutationState(current) !== approved.state)
								throw new Error("The resource changed after approval.");
							before = current;
						},
						stateDir: process.env.XCSH_REPLACEMENT_STATE_DIR,
						contextMatches: () => {
							try {
								assertCurrent();
								return true;
							} catch {
								return false;
							}
						},
					});
					if (guarded) {
						return guarded.details
							? { ...guarded, details: { ...guarded.details, scope, contextScope: contextLabel } }
							: guarded;
					}
				} else if (params.replacementId || params.onImmutableSelectionChange)
					return this.#errorResult("No immutable selection contract matches this request; no mutation was sent.");
			} catch {
				return this.#errorResult(
					"Immutable mutation preflight failed. Check payload selections and embedded schema; no PUT was sent.",
				);
			}
		} else if (params.replacementId || params.onImmutableSelectionChange)
			return this.#errorResult(
				"Immutable replacement options require the original PUT resource path; no mutation was sent.",
			);
		const invalidateInventory = async () => {
			const namespace = /^\/api\/config\/namespaces\/([^/]+)\//.exec(resolvedPath)?.[1];
			if (namespace)
				await Bun.write(
					path.join(os.tmpdir(), "xcsh-batch-" + namespace + ".json"),
					JSON.stringify({ ts: 0 }),
				).catch(() => {});
		};
		let genericDispatched = false;
		try {
			if (target) {
				const verb = operation === "create" ? "Created" : operation === "delete" ? "Deleted" : "Updated";
				const resourceLabel = target.identity.name
					? humanizeResourceType(target.resource) + " " + target.identity.name
					: resolvedDisplayPath;
				let writeResponse: HttpTransportResponse | undefined;
				const { evidence, resource } = await runVerifiedMutation({
					operation,
					target: mutationTarget,
					before,
					signal,
					assertCurrent,
					problem: target.problem,
					ifMatch: target.ifMatch,
					compare: target.compare && (resource => (merged?.compare ?? target.compare!)(resource)),
					prepare:
						mergePayload &&
						(current => {
							if (!merged) mergePayload(current);
						}),
					unchanged: mergePayload && (current => merged?.compare(current) === undefined),
					quota: operation === "create" ? createQuota() : undefined,
					writeRequestId: requestId,
					read: readMutationTarget,
					write: async conditions => {
						if (approved && uncertaintyKey) {
							this.#lastNamedRead = undefined;
							const compare = merged?.compare ?? target.compare;
							this.#uncertainMutations.set(uncertaintyKey, observation =>
								operation === "delete"
									? observation.evidence.outcome === "absent"
									: !!observation.resource && !!compare && compare(observation.resource) === undefined,
							);
						}
						writeResponse = await mutationHttpResponse(
							await this.#fetch(apiBase, url, {
								...init,
								...(merged && !approved && { body: JSON.stringify(merged.outgoing) }),
								headers: { ...headers, ...conditions },
							}),
							requestId,
						);
						return writeResponse;
					},
				});
				if (approved && uncertaintyKey && ["verified", "unchanged", "rejected"].includes(evidence.outcome))
					this.#uncertainMutations.delete(uncertaintyKey);
				if (quotaReads.length) evidence.quotaReads = quotaReads;
				if (evidence.dispatch.disposition !== "skipped") await invalidateInventory();
				const verification = evidence.verification;
				const loadBalancer = operation === "create" && target.readPath && namedHttpLoadBalancer(target.readPath);
				const certificate =
					loadBalancer &&
					resource &&
					requestsAutomaticCertificate(resolvedPayload) &&
					(evidence.outcome === "verified" || evidence.outcome === "unchanged")
						? observeCertificate(loadBalancer, resource, {
								verifiedAutomaticCreate: evidence.outcome === "verified",
								requestId: verification?.requestIds.at(-1),
							})
						: undefined;
				if (certificate && loadBalancer && resource && evidence.outcome === "verified")
					certificate.handoff = certificateWorkflow(this.session).handoff(
						admitted,
						loadBalancer,
						certificate,
						resource,
					);
				const detail: XcshApiToolDetails = {
					...requestDetails,
					status:
						evidence.dispatch.status ??
						(evidence.dispatch.disposition === "skipped" ? evidence.preflight?.status : undefined) ??
						0,
					durationMs: Math.round(performance.now() - startMs),
					resourceLabel,
					resolvedPayload,
					mutationOutcome: evidence,
					...(certificate && { certificateProvisioning: certificate }),
					...(operation === "create" && { createOutcome: legacyCreateOutcome(evidence) }),
					...(evidence.preflight && {
						mutationPreflight: {
							outcome: evidence.preflight.outcome,
							status: evidence.preflight.status,
							...(evidence.preflight.reason && { reason: evidence.preflight.reason }),
						},
					}),
					...(verification && {
						mutationReadback: {
							outcome:
								verification.outcome === "concurrent" || verification.outcome === "pending"
									? "unavailable"
									: verification.outcome,
							attempts: verification.attempts,
							status: verification.status,
							...(verification.reason && { reason: verification.reason }),
						},
					}),
					...(evidence.dispatch.disposition === "skipped" && { writeAttempted: false }),
					...(evidence.outcome === "verified" && { mutationVerb: verb }),
				};
				const summary =
					evidence.outcome === "verified"
						? (evidence.dispatch.disposition === "ambiguous" ? resourceLabel : verb + " " + resourceLabel) +
							". " +
							evidence.message
						: evidence.message;
				const retained =
					merged && evidence.outcome === "verified" ? "Readback confirmed the retained writable settings." : "";
				const diagnostics =
					evidence.outcome === "rejected" && writeResponse?.body ? JSON.stringify(writeResponse.body) : "";
				return {
					content: [
						{
							type: "text",
							text: [
								summary,
								retained,
								diagnostics,
								...(evidence.warnings ?? []),
								certificate && certificateEvidenceLines(certificate).join("\n"),
							]
								.filter(Boolean)
								.join("\n\n"),
						},
					],
					details: detail,
					isError: (evidence.outcome !== "verified" && evidence.outcome !== "unchanged") || undefined,
				};
			}
			if (genericMutation) {
				assertCurrent();
				fetchSignal.throwIfAborted();
				genericDispatched = true;
			}
			const { response, retried } =
				params.method === "GET"
					? await this.#getWithRetry(apiBase, url, init)
					: { response: await this.#fetch(apiBase, url, init), retried: false };

			const raw = await response.text().catch((error: unknown) => {
				if (genericMutation) return "";
				throw error;
			});
			const durationMs = Math.round(performance.now() - startMs);
			const contentType = response.headers.get("content-type") ?? "";
			if (securityRoute && securityExecution) {
				return await this.#securityResult(
					{
						...requestDetails,
						status: response.status,
						durationMs,
					},
					response.ok,
					securityExecution,
					securityRoute,
					securityPayload,
					raw,
				);
			}
			let bodyText = raw;
			if (contentType.includes("application/json")) {
				try {
					bodyText = JSON.stringify(JSON.parse(raw));
				} catch {
					// Unparseable JSON body — fall back to raw text
				}
			}
			const statusLine = `${response.status} ${response.statusText}`;
			const bodySize = raw.length;
			let parsedBody: Record<string, unknown> | null = null;
			let itemCount: number | undefined;
			try {
				parsedBody = JSON.parse(raw) as Record<string, unknown>;
				if (Array.isArray(parsedBody?.items)) itemCount = (parsedBody.items as unknown[]).length;
			} catch {
				// Not JSON
			}
			const detail: XcshApiToolDetails = {
				...requestDetails,
				status: response.status,
				durationMs,
				bodySize,
				itemCount,
				contentType: contentType || undefined,
				readOutcome:
					params.method === "GET"
						? classifyReadOutcome(
								response.status,
								xcshPathname(resolvedDisplayPath),
								parsedBody,
								raw.trim() === "",
							)
						: undefined,
				retried: retried || undefined,
				resolvedPayload,
			};
			if (
				this.reviewMutations &&
				owner &&
				params.method === "GET" &&
				response.status === 200 &&
				!response.redirected &&
				configurationRead(detail) &&
				apiFields(parsedBody?.metadata)?.name &&
				isUnchangedConsoleExecution(this.session.settings, admitted)
			) {
				this.#lastNamedRead = {
					url,
					sessionId: owner.getSessionId(),
					execution: admitted,
					at: Date.now(),
					response: {
						httpStatus: response.status,
						body: parsedBody!,
						requestId,
						etag: response.headers.get("etag") ?? undefined,
					},
				};
			}
			const loadBalancer = params.method === "GET" && namedHttpLoadBalancer(resolvedPath);
			const certificate =
				loadBalancer && !response.redirected
					? observeCertificate(loadBalancer, jsonFields(parsedBody), {
							expectedUid: params.expectedCertificateUid,
							status: response.status,
							requestId,
							retryAfter: response.headers.get("retry-after") ?? undefined,
						})
					: undefined;
			if (certificate) detail.certificateProvisioning = certificate;

			if (genericMutation) {
				const disposition = mutationDisposition(response.redirected ? undefined : response.status);
				const message = "Verification unavailable. The catalog did not establish a named verification route.";
				detail.mutationOutcome = {
					operation,
					target: mutationTarget,
					outcome: "unavailable",
					message,
					dispatch: { disposition, status: response.status, requestId },
				};
				if (disposition === "acknowledged" || disposition === "accepted") {
					await invalidateInventory();
					detail.mutationVerb =
						operation === "create" ? "Created" : operation === "delete" ? "Deleted" : "Updated";
					const fields = resolvedDisplayPath.split("/").filter(Boolean);
					const name = operation === "create" ? jsonFields(parsedBody?.metadata)?.name : fields.at(-1);
					const kind = fields.at(operation === "create" ? -1 : -2);
					detail.resourceLabel =
						typeof name === "string" && kind ? humanizeResourceType(kind) + " " + name : resolvedDisplayPath;
				}
				if (response.redirected || (response.status >= 300 && response.status < 400))
					return this.#errorResult(statusLine + "\n\nThe redirect was rejected. " + message, detail);
			}
			const mutationSummary = detail.mutationOutcome
				? "\n\n" + (response.ok ? "The API accepted the request. " : "") + detail.mutationOutcome.message
				: "";
			const invalidWindow =
				query &&
				(response.status === 400 || response.status === 422 || response.status >= 500) &&
				reversedTelemetryTimeRange(resolvedPayload);
			const guidance = invalidWindow
				? "Set start_time at or before end_time."
				: this.#statusGuidance(detail, tenant !== undefined);
			if (guidance) {
				if (
					params.method === "PUT" &&
					/(?:Https|Http).*?(?:HttpsAutoCert|cannot.*(?:change|replace)|type)/i.test(bodyText)
				) {
					return this.#errorResult(
						`${statusLine}\n\n${bodyText}\n\nPossible immutable selection rejection. Read the schema contract and request recreation only for an explicit conversion; this error does not authorize DELETE.`,
						detail,
					);
				}
				let errorCodePrefix = "";
				const codeLabel = parsedBody ? XCSH_ERROR_CODES[parsedBody.code as number] : undefined;
				if (codeLabel) {
					errorCodePrefix = `[${codeLabel}] `;
					detail.errorCodeLabel = codeLabel;
				}
				return this.#errorResult(
					`${statusLine}\n\n${bodyText}\n\n${errorCodePrefix}${guidance}${mutationSummary}`,
					detail,
				);
			}
			if (
				response.ok &&
				!response.redirected &&
				!tenant &&
				params.method === "GET" &&
				resolvedDisplayPath === WHOAMI_PATH &&
				parsedBody?.type === "USER"
			) {
				const profile = this.session.personProfileService;
				const username = nonblankString(parsedBody.name);
				const identifier = nonblankString(parsedBody.user_uuid) ?? username;
				const tenantId = detail.scope?.tenant;
				const canCommit = () => !this.session.getPlanModeState?.()?.enabled && !isRemoteAsk(this.session.settings);
				if (profile && identifier && tenantId && canCommit() && !fetchSignal.aborted) {
					try {
						await profile.observeAccount(
							{ provider: "f5-xc", principalType: "user", identifier, username, tenantId },
							"xc-whoami",
							fetchSignal,
							canCommit,
						);
					} catch {
						// The authenticated read still succeeds when profile storage is unavailable.
					}
				}
			}
			const itemCountSummary = itemCount === undefined ? "" : `\n\nItem count: ${itemCount}`;
			if (query && response.ok) detail.queryCoverage = xcshQueryCollectionCoverage(query, objectValue(parsedBody));
			const querySummary =
				query && response.ok ? `\n\n${["Query completed.", ...(detail.queryCoverage ?? [])].join("\n")}` : "";
			if (response.ok && parsedBody && auditPath && auditScope) {
				const continuation = this.#auditCursors.record(
					auditScope,
					auditPayload,
					parsedBody,
					Boolean(auditPath[2]),
					previousCursor,
				);
				if (auditPath[2]) detail.auditContinuation = continuation;
			}
			const continuationSummary = detail.auditContinuation
				? `\n\n${auditContinuationLines(detail.auditContinuation).join("\n")}`
				: "";
			const configurationEvidence = response.ok && parsedBody ? verifiedConfiguration : unavailableConfiguration;
			const result: XcshApiResult = {
				content: [
					{
						type: "text",
						text: `${statusLine}\n\n${bodyText}${itemCountSummary}${querySummary}${continuationSummary}${mutationSummary}`,
					},
					...(certificate
						? [{ type: "text" as const, text: certificateEvidenceLines(certificate).join("\n") }]
						: []),
					...(configurationRead(detail) ? [configurationEvidence] : []),
				],
				details: detail,
				isError: response.status >= 400 || undefined,
			};
			if (
				this.session.hasUI &&
				response.ok &&
				!response.redirected &&
				!fetchSignal.aborted &&
				params.method === "GET" &&
				consoleContext(admitted) &&
				parsedBody
			) {
				const identity = consoleApiIdentity(resolvedDisplayPath, parsedBody);
				if (identity?.name) return withConsoleRows(result, { named: identity, rows: [] });
				if (identity && Array.isArray(parsedBody.items)) {
					const rows = parsedBody.items.slice(0, consoleRowLimit).flatMap(item => {
						const row = consoleApiIdentity(resolvedDisplayPath, item, true);
						return row ? [row] : [];
					});
					return withConsoleRows(result, { list: identity, rows });
				}
			}
			return result;
		} catch (err) {
			const durationMs = Math.round(performance.now() - startMs);
			if (securityRoute)
				return this.#errorResult(
					signal?.aborted
						? "Security telemetry request cancelled."
						: "Security telemetry request failed before an HTTP response.",
					{ ...requestDetails, status: 0, durationMs },
				);
			const loadBalancer = params.method === "GET" && namedHttpLoadBalancer(resolvedPath);
			const timedOut = timeoutSignal.aborted || (err instanceof Error && err.name === "TimeoutError");
			const detail: XcshApiToolDetails = {
				...requestDetails,
				status: 0,
				durationMs,
				resolvedPayload,
				readOutcome:
					params.method === "GET" ? (signal?.aborted ? "cancelled" : timedOut ? "timeout" : "failed") : undefined,
				...(loadBalancer && {
					certificateProvisioning: observeCertificate(loadBalancer, undefined, {
						expectedUid: params.expectedCertificateUid,
						requestId,
						status: 0,
					}),
				}),
			};
			if (genericMutation) {
				const message = genericDispatched
					? "The write ended without an HTTP response. Verification unavailable."
					: "The target scope changed or the operation was cancelled before dispatch.";
				return this.#errorResult(message, {
					...detail,
					mutationOutcome: {
						operation,
						target: mutationTarget,
						message,
						outcome: genericDispatched ? "unavailable" : "blocked",
						dispatch: genericDispatched ? { disposition: "ambiguous", requestId } : { disposition: "skipped" },
					},
				});
			}
			const ctxLabel = contextLabel ? ` (context: \`${contextLabel}\`)` : "";
			if (signal?.aborted || timedOut || (err instanceof Error && err.name === "AbortError")) {
				const message = signal?.aborted
					? "Request cancelled."
					: `Request timed out after 30s${ctxLabel}. The API endpoint may be unreachable. Verify the API URL with \`/login show\`.`;
				return this.#errorResult(message, detail);
			}
			const message = err instanceof Error ? err.message : String(err);
			if (/ENOTFOUND|ECONNREFUSED|EAI_AGAIN|dns/i.test(message))
				return this.#errorResult(
					`Network error${ctxLabel}: ${message}. The API URL may be incorrect. Check with \`/login show\`.`,
					detail,
				);
			return this.#errorResult(`Request failed${ctxLabel}: ${message}`, detail);
		}
	}
}
