import { describe, expect, it } from "bun:test";
import { Settings } from "../src/config/settings";
import {
	classifyXcContext,
	resolveXcContextIntent,
	type XcContextMode,
} from "../src/routing/xc-context-classification";
import {
	type ContextExecutionSnapshot,
	captureNextContextExecution,
	setContextExecutionDelegatedTenant,
} from "../src/services/context-execution";

const base: ContextExecutionSnapshot = {
	authority: "context",
	environment: { XCSH_CONTEXT_NAME: "profile", XCSH_API_URL: "https://operator.example.test" },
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

describe("XC context classification", () => {
	it.each(cases)("classifies from admitted context authority", (execution, mode) => {
		expect(classifyXcContext(execution)).toBe(mode);
	});

	it("binds the role to the admitted snapshot across scope changes", () => {
		const settings = Settings.isolated({
			"xcsh.contextAuthority": "context",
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
		expect(classifyXcContext(managed)).toBe("managed");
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
});
