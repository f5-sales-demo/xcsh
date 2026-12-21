import type { CreateOutcome, CreateQuotaGuard } from "./create-outcome";
import type { MutationEndpointContract } from "./mutation-contract";
import type { MutationOutcome } from "./mutation-outcome";

export interface ApiSpecDomainResource {
	readonly name: string;
	readonly description: string;
	readonly schemaComponents?: readonly string[];
	readonly apiPaths?: readonly string[];
	readonly tier?: string;
	readonly icon?: string;
	readonly descriptionShort?: string;
	readonly supportsLogs?: boolean;
	readonly supportsMetrics?: boolean;
	readonly dependencies?: {
		readonly required: readonly string[];
		readonly optional: readonly string[];
	};
	readonly relationshipHints?: readonly string[];
	readonly catalogCategories?: readonly string[];
}

export interface ApiSpecDomainEntry {
	readonly domain: string;
	readonly title: string;
	readonly description: string;
	readonly descriptionShort: string;
	readonly category: string;
	readonly pathCount: number;
	readonly schemaCount: number;
	readonly complexity: string;
	readonly resources: readonly ApiSpecDomainResource[];
}

export interface ApiSpecValidationResourceEntry {
	readonly create?: readonly string[];
	readonly update?: readonly string[];
	readonly minimum_config?: readonly string[];
}

export interface ApiSpecIndex {
	readonly version: string;
	readonly timestamp: string;
	readonly domains: readonly ApiSpecDomainEntry[];
}

export interface ResourceManifest {
	kind: string;
	metadata: {
		name: string;
		namespace?: string;
		labels?: Record<string, string>;
		annotations?: Record<string, string>;
		description?: string;
		disable?: boolean;
	};
	spec: Record<string, unknown>;
	rawObject: Record<string, unknown>;
}

export interface ParsedResourceArgs {
	filenames: string[];
	namespace?: string;
	outputFormat: "json" | "yaml" | "table" | "wide";
	dryRun?: "client";
	recursive: boolean;
	kind?: string;
	name?: string;
}

export interface ParsedExportArgs {
	kind?: string;
	name?: string;
	namespace?: string;
	outputFormat: "json" | "yaml";
	outputFile?: string;
	all: boolean;
}

export interface ResolvedKind {
	kind: string;
	domain: string;
	resource: ApiSpecDomainResource;
	paths: {
		list: string;
		get: string;
		create: string;
		update: string;
		delete: string;
	};
	validation?: ApiSpecValidationResourceEntry;
	mutationContract?: (operation: "create" | "update" | "delete") => MutationEndpointContract;
	validateFields?: (object: Record<string, unknown>, operation: "create" | "update") => ValidationError[];
}

export type ValidationErrorCode =
	| "MISSING_FIELD"
	| "UNKNOWN_KIND"
	| "INVALID_TYPE"
	| "PARSE_ERROR"
	| "DUPLICATE_NAME"
	| "INVALID_MAP";

export type ValidationWarningCode = "EXTRA_FIELD" | "DEPRECATED_FIELD";

export interface ValidationError {
	path: string;
	message: string;
	code: ValidationErrorCode;
}

export interface ValidationWarning {
	path: string;
	message: string;
	code: ValidationWarningCode;
}

export interface ManifestValidationResult {
	valid: boolean;
	errors: ValidationError[];
	warnings: ValidationWarning[];
}

export interface DiffEntry {
	path: string;
	oldValue?: unknown;
	newValue?: unknown;
}

export interface ResourceDiff {
	hasDifferences: boolean;
	added: DiffEntry[];
	removed: DiffEntry[];
	changed: DiffEntry[];
	unchangedCount: number;
}

export type ResourceErrorKind = "validation" | "api" | "network" | "auth" | "conflict" | "not_found";

export interface ResourceError {
	kind: ResourceErrorKind;
	message: string;
	httpStatus?: number;
	manifestIndex?: number;
	resourceName?: string;
	resourceKind?: string;
}

export type OperationResult = { createOutcome?: CreateOutcome; mutationOutcome?: MutationOutcome } & (
	| { status: "created"; resource: Record<string, unknown>; durationMs: number }
	| { status: "updated"; resource: Record<string, unknown>; diff: ResourceDiff; durationMs: number }
	| { status: "unchanged"; resource: Record<string, unknown> }
	| { status: "deleted"; name: string; kind: string; durationMs: number }
	| { status: "error"; error: ResourceError }
	| { status: "dry-run"; action: "create" | "update" | "delete"; diff?: ResourceDiff }
);

export interface HttpTransportRequest {
	method: "GET" | "POST" | "PUT" | "DELETE";
	url: string;
	body?: Record<string, unknown>;
	headers?: Record<string, string>;
	signal?: AbortSignal;
}

export interface HttpTransportResponse {
	httpStatus: number;
	body?: Record<string, unknown>;
	requestId?: string;
	retryAfter?: string;
	etag?: string;
	location?: string;
}

export interface HttpTransport {
	request(req: HttpTransportRequest): Promise<HttpTransportResponse>;
}

export interface ResourceClientOptions {
	apiUrl: string;
	apiToken: string;
	namespace: string;
	dryRun?: "client";
	resolvePayloadVars?: (json: string) => string;
	transport?: HttpTransport;
	createQuota?: CreateQuotaGuard;
	assertCurrent?: () => void;
	signal?: AbortSignal;
	tenant?: string;
}

export type ResourceOperation = "apply" | "create" | "update" | "get" | "delete" | "diff" | "export" | "validate";

export interface ManifestOperationInput {
	index: number;
	sourcePath: string;
	manifest: ResourceManifest;
}

export interface ResourceOperationItem {
	createOutcome?: CreateOutcome;
	mutationOutcome?: MutationOutcome;
	index: number;
	sourcePath?: string;
	kind?: string;
	name?: string;
	namespace?: string;
	status: string;
	action?: "create" | "update" | "delete";
	durationMs?: number;
	resource?: Record<string, unknown>;
	items?: Record<string, unknown>[];
	manifest?: { kind: string; metadata: Record<string, unknown>; spec: Record<string, unknown> };
	manifests?: Array<{ kind: string; metadata: Record<string, unknown>; spec: Record<string, unknown> }>;
	diff?: ResourceDiff;
	isNew?: boolean;
	validation?: ManifestValidationResult;
	error?: ResourceError;
}

export interface ResourceOperationCounts {
	total: number;
	succeeded: number;
	failed: number;
	[status: string]: number;
}

export interface ResourceOperationReport {
	schemaVersion: 1;
	operation: ResourceOperation;
	success: boolean;
	counts: ResourceOperationCounts;
	results: ResourceOperationItem[];
}

export interface KindResolver {
	resolveKind(kind: string): ResolvedKind;
	getAllKnownKinds(): string[];
	getKindsWithApiPaths(): string[];
}
