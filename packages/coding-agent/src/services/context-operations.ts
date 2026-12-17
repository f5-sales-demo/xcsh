import * as fs from "node:fs";
import { isPointerContext, newContextId, normalizeApiUrl } from "@f5-sales-demo/pi-utils";
import { CliUsageError } from "@f5-sales-demo/pi-utils/cli";
import {
	ContextError,
	type ContextService,
	type ContextTarget,
	contextSelector,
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
export interface ContextOperation {
	action: ContextAction;
	target?: ContextTarget;
	globalSelector?: string;
	source?: ContextTarget["source"];
	apiUrl?: string;
	apiToken?: string;
	confirm?: boolean;
	includeToken?: boolean;
	overwrite?: boolean;
	bundle?: unknown;
	env?: Record<string, string>;
	unset?: string[];
}

function assertCredentialUrl(apiUrl: string): void {
	try {
		const url = new URL(apiUrl);
		if (url.protocol !== "https:" || url.username || url.password) throw new Error();
	} catch {
		throw new CliUsageError("Tenant URL must be HTTPS without embedded credentials.");
	}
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
export async function executeContextOperation(
	service: ContextService,
	op: ContextOperation,
	cwd: string,
): Promise<unknown> {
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
		assertCredentialUrl(op.apiUrl);
		const apiUrl = normalizeApiUrl(op.apiUrl);
		const apiToken = op.apiToken;
		const direct = await service.validateToken({ apiUrl, apiToken, timeoutMs: 5000 });
		if (direct.status !== "connected") return direct;
		const delegatedAccess = await hasDiscoverableManagedTenants(apiUrl, apiToken);
		const source = op.source ?? "global";
		const context = await service.createContext(
			{
				apiUrl,
				apiToken,
				delegatedAccess,
				defaultNamespace: "default",
			},
			source,
			cwd,
		);
		return { target: { name: context.name, source }, selector: contextSelector(context), saved: true };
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
	if (!op.target) throw new CliUsageError(`context ${op.action} requires an explicit selector`);
	const target = op.target;
	for (const key of Object.keys(op.env ?? {}))
		if (!isInjectableContextEnvKey(key))
			throw new CliUsageError("Only non-reserved XCSH_ environment keys are allowed.");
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
	if (op.action === "unlink") {
		if (target.source !== "local" || !original || !isPointerContext(JSON.parse(original)))
			throw new ContextError("The selected profile is not a project link.");
		fs.unlinkSync(file);
		service.clearProjectActive(target.name, cwd);
		return { target, unlinked: true };
	}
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
	if (op.action === "env" && !op.env && !op.unset) return { target, env: maskedContext(context).env ?? {} };
	if (op.action === "edit" && !op.apiUrl && op.apiToken === undefined)
		throw new CliUsageError("context edit requires --url or --token-stdin");
	if (original && isPointerContext(JSON.parse(original))) {
		if (op.apiUrl || op.apiToken !== undefined)
			throw new CliUsageError("Edit the linked global context explicitly with --source global.");
		const pointer = JSON.parse(original);
		const overrides = { ...pointer.overrides };
		if (op.env || op.unset) {
			overrides.env = { ...overrides.env, ...op.env };
			for (const key of op.unset ?? []) delete overrides.env[key];
			overrides.unsetEnv = [...new Set([...(overrides.unsetEnv ?? []), ...(op.unset ?? [])])].filter(
				key => !(key in (op.env ?? {})),
			);
			overrides.sensitiveKeys = [
				...new Set([...(context.sensitiveKeys ?? []), ...Object.keys(op.env ?? {}).filter(isSensitiveEnvKey)]),
			].filter(key => !overrides.unsetEnv.includes(key));
		}
		await service.writePointer(target, { ...pointer, overrides }, original, cwd);
	} else {
		const next = {
			...context,
			apiUrl: op.apiUrl ?? context.apiUrl,
			apiToken: op.apiToken ?? context.apiToken,
		};
		if (op.apiUrl || op.apiToken !== undefined) {
			assertCredentialUrl(next.apiUrl);
			next.apiUrl = normalizeApiUrl(next.apiUrl);

			const check = await service.validateToken({
				apiUrl: next.apiUrl,
				apiToken: next.apiToken,
				timeoutMs: 5000,
			});
			if (check.status !== "connected") return { target, ...check };
			next.delegatedAccess = await hasDiscoverableManagedTenants(next.apiUrl, next.apiToken);
		}
		if (op.env || op.unset) {
			for (const key of Object.keys(op.env ?? {}))
				if (!isInjectableContextEnvKey(key))
					throw new CliUsageError("Only non-reserved XCSH_ environment keys are allowed.");
			next.env = { ...context.env, ...op.env };
			for (const key of op.unset ?? []) delete next.env[key];
			next.sensitiveKeys = [
				...new Set([...(context.sensitiveKeys ?? []), ...Object.keys(op.env ?? {}).filter(isSensitiveEnvKey)]),
			].filter(key => key in next.env!);
		}
		await service.saveTarget(target, next, original, cwd);
	}
	return { target, selector: contextSelector(service.resolveTarget(target, cwd)), saved: true };
}
