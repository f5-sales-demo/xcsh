import * as fs from "node:fs";
import { isContextId, isPointerContext, newContextId, normalizeApiUrl } from "@f5-sales-demo/pi-utils";
import { CliUsageError } from "@f5-sales-demo/pi-utils/cli";
import { expandTilde } from "../tools/path-utils";
import {
	ContextError,
	type ContextService,
	type ContextTarget,
	contextSelector,
	type TokenValidationResult,
	type XCSHContext,
} from "./xcsh-context";
import { hasDiscoverableManagedTenants } from "./xcsh-delegated-access";
import { isInjectableContextEnvKey, isSensitiveEnvKey } from "./xcsh-env";

export const CONTEXT_ACTIONS = [
	"list",
	"show",
	"validate",
	"create",
	"edit",
	"delete",
	"link",
	"unlink",
	"env",
	"import",
	"export",
] as const;
export type ContextAction = (typeof CONTEXT_ACTIONS)[number];
interface ContextEnvironmentChange {
	env?: Record<string, string>;
	unset?: string[];
	/** Typed slash commands historically allowed global metadata keys that are never projected into subprocesses. */
	allowLegacyEnvKeys?: true;
}

export interface ContextOperation extends ContextEnvironmentChange {
	action: ContextAction;
	target?: ContextTarget;
	globalSelector?: string;
	expectedProjectSelection?: string;
	source?: ContextTarget["source"];
	apiUrl?: string;
	apiToken?: string;
	confirm?: boolean;
	includeToken?: boolean;
	overwrite?: boolean;
	bundle?: unknown;
}

function connectionUrl(apiUrl: string): string {
	try {
		const url = new URL(apiUrl);
		if (url.protocol !== "https:" || url.username || url.password) throw new Error();
		return normalizeApiUrl(apiUrl);
	} catch {
		throw new CliUsageError("Tenant URL must be HTTPS without embedded credentials.");
	}
}

export function canRetainConnectionToken(savedUrl: string, draftUrl: string): boolean {
	return connectionUrl(savedUrl) === connectionUrl(draftUrl);
}

/** Shared verification for new and edited credentials. Verify the operating API before discovery. */
export async function verifyConnectionCredentials(
	service: ContextService,
	apiUrl: string,
	apiToken: string,
	signal?: AbortSignal,
): Promise<{ validation: TokenValidationResult; delegatedAccess?: true }> {
	const origin = connectionUrl(apiUrl);
	const validation = await service.validateToken({
		apiUrl: origin,
		apiToken,
		timeoutMs: 5000,
		...(signal ? { signal } : {}),
	});
	if (validation.status !== "connected" || signal?.aborted) return { validation };
	const delegatedAccess = await hasDiscoverableManagedTenants(origin, apiToken, signal);
	return { validation, delegatedAccess };
}

/** Commit a verified draft against the file that the caller reviewed. */
export async function saveVerifiedConnection(
	service: ContextService,
	target: ContextTarget,
	draft: XCSHContext,
	expectedFile: string | null,
	cwd: string,
): Promise<{ target: ContextTarget; selector: string; saved: true }> {
	if (expectedFile === null) await service.createContext(draft, target.source, cwd, target.name);
	else await service.saveTarget(target, draft, expectedFile, cwd);
	return { target, selector: contextSelector(service.resolveTarget(target, cwd)), saved: true };
}

export function parseContextBundle(bytes: string): unknown {
	try {
		return JSON.parse(bytes);
	} catch {
		throw new ContextError("Import is not valid JSON.");
	}
}

/** Read the exact input used by both the slash review and the import operation. */
export function readContextImport(raw: string): { bundle: unknown; overwrite: boolean } | undefined {
	let source = raw.trim();
	const leadingFlag = /^--overwrite(?:\s+|$)/;
	const trailingFlag = /(?:^|\s+)--overwrite$/;
	const overwrite = leadingFlag.test(source) || trailingFlag.test(source);
	if (overwrite) source = source.replace(leadingFlag, "").replace(trailingFlag, "").trim();
	if (!source) return undefined;
	if (source.startsWith("{")) return { bundle: parseContextBundle(source), overwrite };
	const path = expandTilde(source, process.env.HOME);
	if (!fs.existsSync(path)) throw new ContextError("Import file not found.");
	return { bundle: parseContextBundle(fs.readFileSync(path, "utf8")), overwrite };
}

export function parseSlashEnvAssignments(text: string): Record<string, string> {
	return Object.fromEntries(
		Array.from(text.matchAll(/([A-Za-z_][A-Za-z0-9_]*)=(\S+)/g), match => [match[1], match[2]]),
	);
}

/** Preserve the interactive shorthand for variable removal. */
const ENV_NOISE_WORDS = new Set([
	"remove",
	"unset",
	"delete",
	"clear",
	"drop",
	"env",
	"environment",
	"variable",
	"variables",
	"var",
	"vars",
	"from",
	"my",
	"context",
	"the",
]);

export function parseSlashEnvKeys(text: string): string[] {
	return text
		.split(/\s+/)
		.filter(key => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !ENV_NOISE_WORDS.has(key.toLowerCase()));
}

export async function updateContextEnvironment(
	service: ContextService,
	target: ContextTarget,
	change: ContextEnvironmentChange,
	cwd: string,
): Promise<{ sensitive: string[]; removed: string[] }> {
	if (!change.allowLegacyEnvKeys && Object.keys(change.env ?? {}).some(key => !isInjectableContextEnvKey(key)))
		throw new CliUsageError("Only non-reserved XCSH_ environment keys are allowed.");
	const { sensitive } = change.env ? await service.setEnvVars(target, change.env, cwd) : { sensitive: [] };
	const { removed } = change.unset ? await service.unsetEnvVars(target, change.unset, cwd) : { removed: [] };
	return { sensitive, removed };
}

export function maskedContext(context: XCSHContext): Record<string, unknown> {
	return {
		id: context.name,
		selector: contextSelector(context),
		apiUrl: context.apiUrl,
		delegatedAccess: context.delegatedAccess === true,
		version: context.version,
		metadata: context.metadata,
		knowledgeSources: context.knowledgeSources,
		includeSkills: context.includeSkills,
		excludeSkills: context.excludeSkills,
		sensitiveKeys: context.sensitiveKeys,
		apiToken: "••••",
		env: context.env
			? Object.fromEntries(
					Object.entries(context.env).map(([key, value]) => [
						key,
						isSensitiveEnvKey(key) || context.sensitiveKeys?.includes(key) ? "••••" : value,
					]),
				)
			: undefined,
	};
}

/** No prompts, model inference, rendering, or implicit target selection. */
export async function executeContextOperation(service: ContextService, op: ContextOperation, cwd: string) {
	if (op.action === "list")
		return (await service.listChoices(cwd, op.source ? [op.source] : undefined)).map(choice => ({
			target: choice.target,
			...(choice.context ? { selector: contextSelector(choice.context) } : {}),
			...(choice.context ? { context: maskedContext(choice.context) } : { error: choice.error }),
		}));
	if (op.action === "import") return service.importContexts(op.bundle, { overwrite: op.overwrite ?? false });
	if (op.action === "export") {
		if (op.target?.source === "local") throw new CliUsageError("Bundle export uses global contexts.");
		return service.exportContexts({
			names: op.target ? [op.target.name] : undefined,
			includeToken: op.includeToken ?? false,
		});
	}
	if (op.action === "create") {
		if (!op.apiUrl || !op.apiToken) throw new CliUsageError("context create requires URL and --token-stdin");
		const apiUrl = connectionUrl(op.apiUrl);
		const apiToken = op.apiToken;
		const { validation, delegatedAccess } = await verifyConnectionCredentials(service, apiUrl, apiToken);
		if (validation.status !== "connected") return validation;
		const target: ContextTarget = { name: newContextId(), source: op.source ?? "global" };
		return saveVerifiedConnection(
			service,
			target,
			{ name: target.name, apiUrl, apiToken, delegatedAccess, defaultNamespace: "default" },
			null,
			cwd,
		);
	}
	if (op.action === "link") {
		const profile =
			op.target ?? (op.globalSelector ? service.selectTarget(op.globalSelector, cwd, "global") : undefined);
		if (profile?.source !== "global") throw new CliUsageError("context link requires a global selector");
		const target: ContextTarget = { name: newContextId(), source: "local" };
		await service.writePointer(target, { id: target.name, profileId: profile.name }, null, cwd);
		try {
			service.writeProjectActive(target.name, cwd);
		} catch (error) {
			service.unlinkSavedTarget(target, cwd);
			throw error;
		}
		return { target, selector: contextSelector(service.resolveTarget(target, cwd)), linked: true };
	}
	if (op.action === "unlink") {
		const selection =
			op.target && op.expectedProjectSelection === undefined ? undefined : service.readProjectActive(cwd);
		if (op.expectedProjectSelection !== undefined && selection !== op.expectedProjectSelection)
			throw new ContextError("The project selection changed. Review it again.");
		const name = op.target?.name ?? selection;
		if (!name) throw new ContextError("No active project link.");
		if (!op.target && !isContextId(name)) {
			service.clearProjectActive(name, cwd);
			return { repaired: true };
		}
		const target = op.target ?? { name, source: "local" };
		const file = service.targetPath(target, cwd);
		if (
			target.source !== "local" ||
			!fs.existsSync(file) ||
			!isPointerContext(JSON.parse(fs.readFileSync(file, "utf8")))
		)
			throw new ContextError("The selected profile is not a project link.");
		service.unlinkSavedTarget(target, cwd);
		service.clearProjectActive(name, cwd);
		return { target, unlinked: true };
	}
	if (!op.target) throw new CliUsageError(`context ${op.action} requires an explicit selector`);
	const target = op.target;
	if (op.action === "show") return { target, context: maskedContext(service.resolveTarget(target, cwd)) };
	if (op.action === "validate") {
		const context = service.resolveTarget(target, cwd);
		return {
			target,
			...(await service.validateToken({
				apiUrl: context.apiUrl,
				apiToken: context.apiToken,
				delegatedTenant: context.delegatedTenant,
				timeoutMs: 5000,
			})),
		};
	}
	const file = service.targetPath(target, cwd);
	const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
	if (op.action === "delete") {
		if (!op.confirm) throw new CliUsageError("context delete requires --confirm");
		if (!original) throw new Error("Context does not exist.");
		if (target.source === "global") await service.deleteContext(target.name);
		else {
			service.unlinkSavedTarget(target, cwd);
			service.clearProjectActive(target.name, cwd);
		}
		return { target, deleted: true };
	}
	const context = service.resolveTarget(target, cwd);
	if (op.action === "env") {
		if (!op.env && !op.unset) return { target, env: maskedContext(context).env ?? {} };
		await updateContextEnvironment(service, target, op, cwd);
		return { target, selector: contextSelector(context), saved: true };
	}
	if (!op.apiUrl && op.apiToken === undefined) throw new CliUsageError("context edit requires --url or --token-stdin");
	if (original && isPointerContext(JSON.parse(original)))
		throw new CliUsageError("Edit the linked global context explicitly with --source global.");

	const apiUrl = connectionUrl(op.apiUrl ?? context.apiUrl);
	if (!canRetainConnectionToken(context.apiUrl, apiUrl) && op.apiToken === undefined)
		throw new CliUsageError("Use --token-stdin with the replacement HTTPS endpoint.");

	const apiToken = op.apiToken ?? context.apiToken;
	const { validation, delegatedAccess } = await verifyConnectionCredentials(service, apiUrl, apiToken);
	if (validation.status !== "connected") return { target, ...validation };
	return saveVerifiedConnection(service, target, { ...context, apiUrl, apiToken, delegatedAccess }, original, cwd);
}
