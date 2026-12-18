import * as fs from "node:fs";
import { newContextId } from "@f5-sales-demo/pi-utils";
import { CliUsageError } from "@f5-sales-demo/pi-utils/cli";
import { expandTilde } from "../tools/path-utils";
import { savedContextOrigin } from "./saved-context-schema";
import {
	ContextError,
	type ContextService,
	type ContextTarget,
	contextSelectionCommands,
	contextSelector,
	DuplicateContextError,
	type TokenValidationResult,
	type XCSHContext,
} from "./xcsh-context";
import { hasDiscoverableManagedTenants } from "./xcsh-delegated-access";
import { isSensitiveEnvKey } from "./xcsh-env";

export const CONTEXT_ACTIONS = [
	"list",
	"show",
	"validate",
	"create",
	"edit",
	"delete",
	"default",
	"env",
	"import",
	"export",
] as const;
export type ContextAction = (typeof CONTEXT_ACTIONS)[number];
interface ContextEnvironmentChange {
	env?: Record<string, string>;
	unset?: string[];
}

export interface ContextOperation extends ContextEnvironmentChange {
	action: ContextAction;
	target?: ContextTarget;
	defaultSelector?: string | null;
	apiUrl?: string;
	apiToken?: string;
	confirm?: boolean;
	includeToken?: boolean;
	overwrite?: boolean;
	bundle?: unknown;
}

function connectionUrl(apiUrl: string): string {
	const origin = savedContextOrigin(apiUrl);
	if (!origin) throw new CliUsageError("Tenant URL must be HTTPS without embedded credentials.");
	return origin;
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
	options?: { deferDiscovery?: boolean },
): Promise<{ validation: TokenValidationResult; delegatedAccess?: true }> {
	const origin = connectionUrl(apiUrl);
	const validation = await service.validateToken({
		apiUrl: origin,
		apiToken,
		timeoutMs: 5000,
		...(signal ? { signal } : {}),
	});
	if (validation.status !== "connected" || signal?.aborted || options?.deferDiscovery) return { validation };
	const delegatedAccess = await hasDiscoverableManagedTenants(origin, apiToken, signal);
	return { validation, delegatedAccess };
}

/** Commit a verified draft against the file that the caller reviewed. */
export async function saveVerifiedConnection(
	service: ContextService,
	target: ContextTarget,
	draft: XCSHContext,
	expectedFile: string | null,
): Promise<{ target: ContextTarget; selector: string; saved: true }> {
	if (expectedFile === null) await service.createContext(draft, target.name);
	else await service.saveTarget(target, draft, expectedFile);
	return { target, selector: contextSelector(service.resolveTarget(target)), saved: true };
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
): Promise<{ sensitive: string[]; removed: string[] }> {
	return service.updateEnvironment(target, change.env ?? {}, change.unset ?? []);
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
export async function executeContextOperation(service: ContextService, op: ContextOperation) {
	if (op.action === "list") {
		const choices = await service.listChoices();
		const commands = new Map(contextSelectionCommands({ choices }).map(command => [command.target.name, command]));
		return choices.map(choice => ({
			target: choice.target,
			...(choice.context
				? {
						selector: contextSelector(choice.context),
						shortSelector: commands.get(choice.target.name)?.value,
						context: maskedContext(choice.context),
						...(choice.duplicates ? { duplicates: choice.duplicates } : {}),
					}
				: { error: choice.error, file: choice.file }),
		}));
	}
	if (op.action === "default")
		return {
			default: op.defaultSelector === undefined ? service.getDefault() : service.setDefault(op.defaultSelector),
		};
	if (op.action === "import") return service.importContexts(op.bundle, { overwrite: op.overwrite ?? false });
	if (op.action === "export") {
		return service.exportContexts({
			names: op.target ? [op.target.name] : undefined,
			includeToken: op.includeToken ?? false,
		});
	}
	if (op.action === "create") {
		if (!op.apiUrl || !op.apiToken) throw new CliUsageError("context create requires URL and --token-stdin");
		const apiUrl = connectionUrl(op.apiUrl);
		const apiToken = op.apiToken;
		const existing = (profiles: readonly Pick<XCSHContext, "apiUrl" | "name">[]) => ({
			target: { name: profiles[0]!.name },
			selector: contextSelector(profiles[0]!),
			existing: true as const,
			profiles: profiles.map(contextSelector),
		});
		const matches = service.checkConnectionCredentials(apiUrl, apiToken);
		if (matches.length) return existing(matches);
		const { validation, delegatedAccess } = await verifyConnectionCredentials(service, apiUrl, apiToken);
		if (validation.status !== "connected") return validation;
		const target = { name: newContextId() };
		try {
			return await saveVerifiedConnection(
				service,
				target,
				{ name: target.name, apiUrl, apiToken, delegatedAccess, defaultNamespace: "default" },
				null,
			);
		} catch (error) {
			if (error instanceof DuplicateContextError) return existing(error.profiles);
			throw error;
		}
	}
	if (!op.target) throw new CliUsageError(`context ${op.action} requires an explicit selector`);
	const target = op.target;
	if (op.action === "show") return { target, context: maskedContext(service.resolveTarget(target)) };
	if (op.action === "validate") {
		const context = service.resolveTarget(target);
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
	if (op.action === "delete") {
		if (!op.confirm) throw new CliUsageError("context delete requires --confirm");
		await service.deleteContext(target.name);
		return { target, deleted: true };
	}
	const { context, raw: original } = service.reviewTarget(target);
	if (op.action === "env") {
		if (!op.env && !op.unset) return { target, env: maskedContext(context).env ?? {} };
		await updateContextEnvironment(service, target, op);
		return { target, selector: contextSelector(context), saved: true };
	}
	if (!op.apiUrl && op.apiToken === undefined) throw new CliUsageError("context edit requires --url or --token-stdin");

	const apiUrl = connectionUrl(op.apiUrl ?? context.apiUrl);
	if (
		!canRetainConnectionToken(context.apiUrl, apiUrl) &&
		(op.apiToken === undefined || op.apiToken === context.apiToken)
	)
		throw new CliUsageError("Use a new --token-stdin with the replacement HTTPS endpoint.");

	const apiToken = op.apiToken ?? context.apiToken;
	const duplicate = service.checkConnectionCredentials(apiUrl, apiToken, target.name);
	if (duplicate.length) throw new DuplicateContextError(duplicate);
	const { validation, delegatedAccess } = await verifyConnectionCredentials(service, apiUrl, apiToken);
	if (validation.status !== "connected") return { target, ...validation };
	return saveVerifiedConnection(service, target, { ...context, apiUrl, apiToken, delegatedAccess }, original);
}
