import { spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getXCSHDefaultLoginProfilePath, isContextId, SAVED_CONNECTION_VERSION } from "@f5-sales-demo/pi-utils";
import type { Settings } from "../src/config/settings";
import { captureNextContextExecution, contextExecutionScope } from "../src/services/context-execution";
import { ContextService, type ContextStatus, type XCSHContext } from "../src/services/xcsh-context";

export function fixtureContextId(label: string): string {
	if (isContextId(label)) return label;
	const hex = createHash("sha256").update(label).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function savedContextFixture(context: XCSHContext) {
	const { name, defaultNamespace: _namespace, delegatedTenant: _tenant, ...fields } = context;
	return {
		...fields,
		id: fixtureContextId(name),
		kind: "connection",
		version: context.version ?? SAVED_CONNECTION_VERSION,
	};
}

export function writeContextFixture(directory: string, context: XCSHContext): void {
	const payload = savedContextFixture(context);
	fs.mkdirSync(directory, { recursive: true });
	fs.writeFileSync(path.join(directory, `${payload.id}.json`), JSON.stringify(payload, null, 2), { mode: 0o600 });
}

export async function saveContextFixture(service: ContextService, context: XCSHContext): Promise<void> {
	const name = fixtureContextId(context.name);
	await service.saveTarget(
		{ name },
		{
			...context,
			name,
			metadata: context.metadata ?? { createdAt: new Date().toISOString() },
		},
		null,
	);
}

export function writeDefaultContextFixture(configDir: string, id: string): void {
	const file = path.join(configDir, "login-profiles", `${id}.json`);
	let origin = "https://fixture.example.test";
	if (isContextId(id) && fs.existsSync(file)) {
		try {
			origin = new URL(JSON.parse(fs.readFileSync(file, "utf8")).apiUrl).origin;
		} catch {
			// Malformed records are intentional in failure tests.
		}
	}
	fs.mkdirSync(configDir, { recursive: true });
	fs.writeFileSync(getXCSHDefaultLoginProfilePath(configDir), JSON.stringify({ id, origin }), { mode: 0o600 });
}

// Unit sessions that replace the HTTP client still model the authenticated saved
// selection and the corresponding applied credentials explicitly.
export function authenticatedFixtureStatus(name: string, tenant: string, namespace: string): ContextStatus {
	return {
		activeContextName: name,
		activeContextTenant: tenant,
		activeContextNamespace: namespace,
		activeContextUrl: null,
		activeContextScope: `${tenant}:${namespace}`,
		credentialSource: "context",
		authStatus: "connected",
		isConfigured: true,
	};
}

/** Tests that mock the API transport still need an applied, authenticated saved selection. */
export function authenticatedFixtureContext(settings: Settings, directory?: string): ContextService {
	const service = ContextService.forSettings(settings, directory);
	mockAuthenticatedFixtureStatus(service, settings);
	return service;
}

export function mockAuthenticatedFixtureStatus(service: ContextService, settings: Settings): void {
	const original = service.getStatus.bind(service);
	spyOn(service, "getStatus").mockImplementation(() => {
		const execution = captureNextContextExecution(settings);
		const scope = contextExecutionScope(execution);
		const { XCSH_LOGIN_PROFILE, XCSH_TENANT, XCSH_NAMESPACE, XCSH_API_URL } = execution.environment;
		if (!scope || !XCSH_LOGIN_PROFILE || !XCSH_TENANT || !XCSH_NAMESPACE) return original();
		return {
			...authenticatedFixtureStatus(XCSH_LOGIN_PROFILE, XCSH_TENANT, XCSH_NAMESPACE),
			activeContextScope: scope,
			activeContextUrl: XCSH_API_URL ?? null,
		};
	});
}
