import { describe, expect, it } from "bun:test";
import { Settings } from "../src/config/settings";
import {
	classifyXcContext,
	describeXcContext,
	resolveXcContextIntent,
	type XcContextMode,
	xcContextTenant,
} from "../src/routing/xc-context-classification";
import {
	type ContextExecutionSnapshot,
	captureNextContextExecution,
	setContextExecutionDelegatedTenant,
} from "../src/services/context-execution";

const base: ContextExecutionSnapshot = {
	authority: "context",
	environment: {
		XCSH_LOGIN_PROFILE: "profile",
		XCSH_API_URL: "https://operator.example.test",
		XCSH_TENANT: "operator",
	},
	sensitiveKeys: [],
};
const cases: [ContextExecutionSnapshot | undefined, XcContextMode][] = [
	[undefined, "unbound"],
	[{ ...base, authority: "environment" }, "environment"],
	[{ ...base, environment: {} }, "unbound"],
	[base, "operating"],
	[{ ...base, delegatedAccess: true }, "management"],
	[{ ...base, delegatedTenant: { routeName: "demo", tenantId: "immutable-id" } }, "managed"],
];

describe("XC login profile classification", () => {
	it.each(cases)("classifies from admitted context authority", (execution, mode) => {
		expect(classifyXcContext(execution)).toBe(mode);
	});

	it("binds the role to the admitted snapshot across scope changes", () => {
		const settings = Settings.isolated({
			"xcsh.loginAuthority": "profile",
			"bash.environment": { ...base.environment, XCSH_API_TOKEN: "synthetic-token" },
		});
		const origin = base.environment.XCSH_API_URL!;
		setContextExecutionDelegatedTenant(settings, origin, undefined, true);
		const management = captureNextContextExecution(settings);
		setContextExecutionDelegatedTenant(
			settings,
			`${origin}/managed_tenant/demo`,
			{ routeName: "demo", tenantId: "immutable-id" },
			true,
		);
		const managed = captureNextContextExecution(settings);
		setContextExecutionDelegatedTenant(settings, origin);
		expect(classifyXcContext(management)).toBe("management");
		expect(xcContextTenant(management)).toBe("operator");
		expect(classifyXcContext(managed)).toBe("managed");
		expect(xcContextTenant(managed)).toBe("demo");
		expect(classifyXcContext(captureNextContextExecution(settings))).toBe("operating");
	});

	it("answers context questions locally without inferring management access from tenant names", () => {
		expect(resolveXcContextIntent("Which tenant am I operating in?", "operating")).toEqual({ kind: "status" });
		expect(resolveXcContextIntent("List managed tenants", "management")).toEqual({ kind: "managed-tenants" });
		expect(resolveXcContextIntent("Does this context have managed tenants?", "managed")).toEqual({
			kind: "managed-tenants",
		});
		expect(resolveXcContextIntent("Explain what a managed tenant is", "operating")).toBeUndefined();
		expect(resolveXcContextIntent("Switch to the operating tenant", "managed")).toBeUndefined();
	});

	it("only admits scoped resource requests against the active tenant", () => {
		const question = "List HTTP load balancers in managed tenant demo in namespace apps";
		expect(resolveXcContextIntent(question, "operating")).toMatchObject({ kind: "conflict" });
		expect(resolveXcContextIntent(question, "management")).toMatchObject({ kind: "conflict" });
		expect(resolveXcContextIntent(question, "managed", "other")).toMatchObject({ kind: "conflict" });
		expect(resolveXcContextIntent(question, "managed", "demo")).toEqual({
			kind: "scoped",
			question: "List HTTP load balancers in namespace apps",
		});
		expect(resolveXcContextIntent("List origin pools in the operating tenant", "managed")).toMatchObject({
			kind: "conflict",
		});
		expect(resolveXcContextIntent("List origin pools across all managed tenants", "management")).toMatchObject({
			kind: "conflict",
		});
		expect(
			resolveXcContextIntent("Show origin pool app in tenant other in namespace apps", "managed", "demo"),
		).toMatchObject({ kind: "conflict" });
		expect(
			resolveXcContextIntent("Show origin pool app in tenant demo in namespace apps", "managed", "demo"),
		).toEqual({
			kind: "scoped",
			question: "Show origin pool app in namespace apps",
		});

		expect(resolveXcContextIntent("List HTTP load balancers in namespace apps", "management")).toBeUndefined();
	});

	it.each([
		"How many origin pools are in managed tenant demo?",
		"Could you show the origin pools in managed tenant demo?",
		"What are the origin pools in managed tenant demo?",
	])("checks the explicit tenant scope in a natural-language question (%s)", question => {
		expect(resolveXcContextIntent(question, "management", "operator")).toMatchObject({ kind: "conflict" });
		expect(resolveXcContextIntent(question, "managed", "demo")).toMatchObject({ kind: "scoped" });
	});

	it("reports the selected managed tenant separately from the operating connection", () => {
		expect(
			describeXcContext(
				"managed",
				{
					activeContextUrl: "https://operator.example.test",
					activeContextTenant: "operator",
					activeOperatingTenant: "operator",
					activeManagedTenant: "demo",
					activeContextNamespace: "apps",
					activeContextName: "profile",
					credentialSource: "context",
					authStatus: "connected",
					isConfigured: true,
					tokenHealth: "ok",
				},
				undefined,
				false,
			),
		).toBe("Managed tenant demo via operating tenant operator. Namespace apps.");
	});
});
