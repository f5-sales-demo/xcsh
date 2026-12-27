import { describe, expect, test } from "bun:test";
import {
	parseTenantOverviewSelection,
	resolveTenantOverviewIntent,
	TENANT_OVERVIEW_TOOL,
} from "../src/routing/tenant-overview-intent";
import type { TenantOverviewQuery } from "../src/services/tenant-overview";
import { tenantOverviewFieldIds } from "../src/services/tenant-overview-fields";

const cases: readonly (readonly [string, readonly string[] | "overview" | undefined])[] = [
	["What is the tenant IP address?", ["ipv4"]],
	["What is my tenant's public IP?", ["ipv4"]],
	["Show the default VIP", ["ipv4"]],
	["What's our IPv6 address?", ["ipv6"]],
	["IPv4 and IPv6", ["ipv4", "ipv6"]],
	["List the IPv4 and IPv6 VIPs", ["ipv4", "ipv6"]],
	["What are both default VIPs?", ["ipv4", "ipv6"]],
	["Show our tenant display name", ["displayName"]],
	["What is the tenant ID?", ["tenantId"]],
	["What is the tenant name?", ["tenantName"]],
	["What is the SSO issuer URL?", undefined],
	["Which company is this tenant configured for?", ["company"]],
	["Is SSO on?", ["sso"]],
	["Is SCIM enabled?", ["scim"]],
	["Is OTP on?", ["otp"]],
	["How long do API tokens last?", ["apiTokenExpiry"]],
	["Max API certificate expiry", ["apiCertificateExpiry"]],
	["What is the kubeconfig lifetime?", ["kubeconfigExpiry"]],
	["When are expired credentials deleted?", ["credentialRetention"]],
	["Where are persistent logs stored?", ["logStorageRegion"]],
	["Which geographic region retains the persistent log data?", ["logStorageRegion"]],
	["What is the idle session timeout?", ["idleTimeout"]],
	["What is the absolute timeout?", ["absoluteTimeout"]],
	["Show session expiration", ["absoluteTimeout", "idleTimeout"]],
	["How many login failures are allowed?", ["maxLoginFailures"]],
	["What is the password minimum length?", ["passwordLength"]],
	["Show the password expiry", ["passwordExpiry"]],
	["What is our password history size?", ["passwordHistory"]],
	["What is the minimum number of digits?", ["passwordDigits"]],
	["How many lowercase characters are required?", ["passwordLowercase"]],
	["How many uppercase characters are required?", ["passwordUppercase"]],
	["Show required special characters", ["passwordSpecial"]],
	["Can I use my username as my password?", ["passwordDisallowUsername"]],
	["Does F5 support have access?", ["supportAccess"]],
	["Is flow collection enabled?", ["flowCollection"]],
	["Show flow anomaly detection status", ["flowAnomalyDetection"]],
	["List Public IP Addresses", ["publicIps"]],
	["Show tenant branding", ["logo"]],
	["Show me all the tenant settings", "overview"],
	["tenant overview", "overview"],
	["Tell me about the current tenant", "overview"],
	["Show the tenant overview", "overview"],
	["Is SSO on and how long do API tokens last?", ["sso", "apiTokenExpiry"]],
	["Show the default IPv4 VIP and support access", ["ipv4", "supportAccess"]],
	["Show the tenant IP, log storage region, and idle timeout", ["ipv4", "logStorageRegion", "idleTimeout"]],
	["Show the tenant IP and list IAM users", ["ipv4"]],
	["Check the tenant idle timeout and check HTTP load balancer quota", ["idleTimeout"]],
	["List IAM users, then show the tenant IP", ["ipv4"]],
	["Enable SSO", undefined],
	["Explain how SSO works", undefined],
	["What is IPv6?", undefined],
	["What is the tenant quota?", undefined],
	["Show service credentials", undefined],
	["What is the IP address of the load balancer?", undefined],
	["Find the VIP in source code", undefined],
	["What IPv6 addresses are available in namespace sample?", undefined],
];

describe("tenant overview scored questions", () => {
	test.each(cases)("%s", (question, expected) => {
		const intent = resolveTenantOverviewIntent(question);
		const args = intent && "query" in intent ? intent.query : undefined;
		expect<readonly string[] | string | undefined>(
			args ? (args.mode === "overview" ? "overview" : args.fields) : undefined,
		).toEqual(expected);
	});

	test("keeps the original sibling clauses", () => {
		expect(resolveTenantOverviewIntent("Show the tenant IP and list IAM users")).toMatchObject({
			query: { mode: "fields", fields: ["ipv4"] },
			remainder: ["list IAM users"],
		});
		expect(resolveTenantOverviewIntent("Check quota, then show the tenant IP")).toMatchObject({
			remainder: ["Check quota"],
		});
	});

	test("projects a full request with an exclusion", () => {
		expect(resolveTenantOverviewIntent("Show all settings except support access")).toMatchObject({
			query: { mode: "fields", fields: tenantOverviewFieldIds.filter(id => id !== "supportAccess") },
		});
	});

	test("follows the preceding field set and asks when the referent is ambiguous", () => {
		expect(resolveTenantOverviewIntent("and the idle timeout?", ["sso"])).toMatchObject({
			query: { mode: "fields", fields: ["idleTimeout"] },
		});
		expect(resolveTenantOverviewIntent("What about the other one?", ["ipv4"])).toMatchObject({
			query: { mode: "fields", fields: ["ipv6"] },
		});
		expect(resolveTenantOverviewIntent("What about the other one?", ["ipv4", "ipv6"])).toHaveProperty(
			"clarification",
		);
		expect(resolveTenantOverviewIntent("What about the other one?")).toBeUndefined();
	});

	test("admits a bounded paraphrase and rejects named foreign scope", () => {
		expect(
			resolveTenantOverviewIntent("For Tenant Overview, how long can a signed-in session remain inactive?"),
		).toEqual({
			interpret: "For Tenant Overview how long can a signed-in session remain inactive?",
			remainder: [],
		});
		expect(resolveTenantOverviewIntent("Show the IPv4 VIP for tenant other-tenant")).toHaveProperty("clarification");
	});

	test("selects only persistent log storage for scoped event-record residency questions", () => {
		const query: TenantOverviewQuery = { mode: "fields", fields: ["logStorageRegion"] };
		expect(resolveTenantOverviewIntent("For Tenant Overview, where do event records persist?")).toEqual({
			query,
			remainder: [],
		});
		expect(resolveTenantOverviewIntent("In which geography do event records persist?", undefined, true)).toEqual({
			query,
			remainder: [],
		});
	});

	test("keeps event-record residency scoped to the active Tenant Overview", () => {
		expect(resolveTenantOverviewIntent("Where do event records persist?")).toBeUndefined();
		expect(resolveTenantOverviewIntent("Where do load balancer event records persist?")).toBeUndefined();
		expect(
			resolveTenantOverviewIntent("For Tenant Overview, where do event records persist for tenant other-tenant?"),
		).toHaveProperty("clarification");
	});

	test("validates utility output without accepting scope, invented fields, or extra keys", () => {
		expect(TENANT_OVERVIEW_TOOL).toBe("xcsh_tenant-overview");
		expect(parseTenantOverviewSelection('{"fields":["idleTimeout","idleTimeout","sso"]}')).toEqual([
			"idleTimeout",
			"sso",
		]);
		expect(parseTenantOverviewSelection('{"fields":["invented"]}')).toBeUndefined();
		expect(parseTenantOverviewSelection('{"fields":["sso"],"tenant":"other"}')).toBeUndefined();
		expect(parseTenantOverviewSelection('{"fields":[]}')).toBeUndefined();
	});
});
