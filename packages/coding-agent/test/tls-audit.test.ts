import { describe, expect, test } from "bun:test";
import { ResourceClient } from "@f5-sales-demo/pi-resource-management";
import { type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme } from "../src/modes/theme/theme";
import {
	auditListenerConfiguration,
	auditOriginConfiguration,
	classifyPqc,
	parseAuditEndpoint,
	readAuditConfiguration,
	type TlsAuditReport,
} from "../src/services/tls-audit";

import { summarizeTlsAudit } from "../src/services/tls-audit-summary";
import {
	clarifyTlsAuditTarget,
	resumesTlsListenerSelection,
	tlsListenerSelectionQuestion,
} from "../src/services/tls-audit-target";
import { SessionManager } from "../src/session/session-manager";
import type { ToolSession } from "../src/tools";
import { TlsAuditTool, tlsAuditPresentation } from "../src/tools/tls-audit";

describe("TLS audit input", () => {
	test("keeps the authority and excludes request data from endpoint evidence", () => {
		expect(parseAuditEndpoint("Shop.example.test:8443").authority).toBe("shop.example.test:8443");
		expect(parseAuditEndpoint("127.0.0.1:444").authority).toBe("127.0.0.1:444");
		expect(parseAuditEndpoint("[::1]").authority).toBe("[::1]");
		expect(parseAuditEndpoint("https://[::1]:444/path")).toEqual({
			authority: "[::1]:444",
			host: "::1",
			port: 444,
		});
		for (const url of [
			"http://example.test",
			"https://secret@example.test",
			"https://example.test/?token=x",
			"https://example.test/#fragment",
			"https://*.example.test",
			"1.0",
		]) {
			expect(() => parseAuditEndpoint(url)).toThrow();
		}
	});
});

describe("TLS audit configuration", () => {
	test("extracts only pool references used by the default and explicit routes", () => {
		const configuration = auditListenerConfiguration(
			{
				https_auto_cert: { tls_config: { low_security: {} }, use_mtls: { trusted_ca_url: "SECRET" } },
				default_route_pools: [{ pool: { name: "default" } }],
				routes: [
					{ simple_route: { origin_pools: [{ pool: { name: "api", namespace: "shared" } }] } },
					{ redirect_route: { url: "https://secret.invalid", pool: { name: "invalid" } } },
				],
			},
			"demo-app",
		);
		expect(configuration.pools.map(pool => [pool.namespace, pool.name])).toEqual([
			["demo-app", "default"],
			["shared", "api"],
		]);
		expect(configuration.obsoleteProfile).toEqual({
			path: ["https_auto_cert", "tls_config"],
			choice: "low_security",
		});
		expect(JSON.stringify(configuration)).not.toContain("SECRET");
		expect(JSON.stringify(configuration)).not.toContain("secret.invalid");
	});

	test("distinguishes unverified origin TLS from upstream client certificate configuration", () => {
		const configuration = auditOriginConfiguration({
			use_tls: {
				skip_server_verification: {},
				use_host_header_as_sni: {},
				use_mtls: { tls_certificates: [{ private_key: "SECRET", certificate_url: "SECRET" }] },
			},
		});
		expect(configuration).toContainEqual({ path: "spec.use_tls.skip_server_verification", value: "Configured" });
		expect(configuration).toContainEqual({ path: "spec.use_tls.use_host_header_as_sni", value: "Configured" });
		expect(configuration).toContainEqual({
			path: "spec.use_tls.use_mtls.tls_certificates",
			value: "1 inline certificate(s)",
		});
		expect(JSON.stringify(configuration)).not.toContain("SECRET");
	});
});

test("reads same-tenant references and previews only the schema-validated profile change", async () => {
	const reads: string[] = [];
	const client = new ResourceClient({
		apiUrl: "https://tenant.example.test",
		apiToken: "SECRET",
		namespace: "demo-app",
		transport: {
			async request(request) {
				expect(request.method).toBe("GET");
				const path = new URL(request.url).pathname;
				reads.push(path);
				if (path.endsWith("/http_loadbalancers/shop"))
					return {
						httpStatus: 200,
						body: {
							metadata: { name: "shop", namespace: "demo-app" },
							system_metadata: { tenant: "example-corp" },
							spec: {
								domains: ["shop.example.test"],
								https_auto_cert: { tls_config: { medium_security: {} }, no_mtls: {} },
								advertise_on_public_default_vip: {},
								default_route_pools: [
									{
										pool: { tenant: "example-corp", namespace: "shared", name: "backend" },
										weight: 1,
										priority: 1,
									},
								],
								round_robin: {},
								more_option: { custom_configuration: "SECRET" },
							},
						},
					};
				return {
					httpStatus: 200,
					body: { spec: { use_tls: { skip_server_verification: {}, no_mtls: {}, disable_sni: {} } } },
				};
			},
		},
	});
	const report = await readAuditConfiguration(client, "demo-app", "shop", new AbortController().signal);
	expect(report.configurationDomains).toEqual(["shop.example.test"]);
	expect(reads).toEqual([
		"/api/config/namespaces/demo-app/http_loadbalancers/shop",
		"/api/config/namespaces/shared/origin_pools/backend",
	]);
	expect(report.remediation?.diff.removed).toEqual([
		{ path: "spec.https_auto_cert.tls_config.medium_security", oldValue: {} },
	]);
	expect(report.remediation?.diff.added).toEqual([
		{ path: "spec.https_auto_cert.tls_config.default_security", newValue: {} },
	]);
	expect(JSON.stringify(report)).not.toContain("SECRET");
});

test("renders a compact saved audit and expands evidence across F5 Red themes and widths", async () => {
	const report: TlsAuditReport = {
		schemaVersion: 1,
		live: [
			{
				scope: "Client to listener",
				target: "audit.test",
				coverage: "partial",
				gaps: [],
				resolved: 2,
				addresses: [
					{
						address: "192.0.2.1",
						sni: "audit.test",
						client: "OpenSSL 3.6.3",
						handshakes: [
							{
								offer: "Modern",
								status: "negotiated",
								protocol: "TLSv1.3",
								group: "X25519MLKEM768",
								clientCertificate: "not requested during handshake",
								certificateRequested: false,
							},
						],
					},
					{
						address: "2001:db8::1",
						sni: "audit.test",
						client: "OpenSSL 3.6.3",
						handshakes: [
							{ offer: "Modern", status: "timeout", clientCertificate: "unknown", certificateRequested: false },
						],
					},
				],
			},
		],
		findings: [],
		references: ["https://www.rfc-editor.org/rfc/rfc10024.html"],
	};
	expect(summarizeTlsAudit(report, true).rows[0]?.["PQC by address"]).toBe(
		"192.0.2.1 · X25519MLKEM768 / 2001:db8::1 · unverified",
	);
	for (const appearance of ["dark", "light"] as const) {
		await initTheme(false, "ascii", false, undefined, undefined, appearance);
		const component = new ToolExecutionComponent("tls_audit", { endpoint: "https://audit.test" }, {}, undefined, {
			requestRender() {},
		} as TUI);
		component.updateResult({ content: [{ type: "text", text: "Audit" }], details: report });
		for (const width of [44, 75, 108]) {
			component.setExpanded(false);
			const preview = component.render(width);
			expect(preview.every(line => visibleWidth(line) === width)).toBe(true);
			const compact = Bun.stripANSI(preview.join("\n"));
			expect(compact).toContain("audit.test");
			expect(compact).toContain("X25519MLKEM768");
			expect(compact.replace(/\s+/g, " ")).toContain("Hybrid PQC negotiated");
			expect(compact).toContain("unverified");
			expect(compact).not.toContain("192.0.2.1");
			component.setExpanded(true);
			const full = Bun.stripANSI(component.render(width).join("\n"));
			expect(full).toContain("192.0.2.1");
			expect(full).toContain("2001:db8::1");
			expect(full).toContain("timeout");
			expect(full).toContain("References");
		}
	}
});

test("treats provider-supplied blank optional arguments as omitted", async () => {
	const session = {
		settings: { get: (key: string) => (key === "xcsh.contextAuthority" ? "context" : undefined) },
	} as unknown as ToolSession;
	const args = { endpoint: "", originEndpoint: "", loadBalancer: "sample", namespace: " " };
	const report = await new TlsAuditTool(session).execute("audit", args);
	expect(report.details?.live).toEqual([]);
	expect(report.details?.configuration?.target).toBe("sample");
	expect(JSON.stringify(tlsAuditPresentation.call(args))).not.toContain("Invalid HTTPS endpoint");
});

test("requires complete hybrid-only offers for a negative PQC result", () => {
	const base: TlsAuditReport["live"][number] = {
		scope: "Client to listener",
		target: "audit.test",
		resolved: 2,
		coverage: "partial",
		gaps: [],
		addresses: [],
	};
	const offer = (name: string, status: string, group?: string) => ({
		offer: name,
		status,
		group,
		clientCertificate: "unknown",
		certificateRequested: false,
	});
	const address = (ip: string, ...handshakes: (typeof base.addresses)[number]["handshakes"]) => ({
		address: ip,
		client: "fixture",
		handshakes,
	});
	const negative = address(
		"192.0.2.1",
		offer("Modern", "negotiated", "X25519"),
		offer("X25519MLKEM768", "rejected"),
		offer("SecP256r1MLKEM768", "rejected"),
		offer("SecP384r1MLKEM1024", "rejected"),
	);
	const positive = address("192.0.2.2", offer("Modern", "negotiated", "X25519MLKEM768"));
	const timeout = address("192.0.2.3", offer("X25519MLKEM768", "timeout"));
	expect(classifyPqc({ ...base, addresses: [negative, positive] })).toMatchObject({
		hybrid: 1,
		absent: 1,
		unverified: 0,
	});
	expect(classifyPqc({ ...base, addresses: [positive, timeout] })).toMatchObject({
		hybrid: 1,
		absent: 0,
		unverified: 1,
	});
	expect(classifyPqc({ ...base, addresses: [negative] })).toMatchObject({ hybrid: 0, absent: 1, unverified: 1 });
	expect(classifyPqc({ ...base, resolved: 1, addresses: [timeout] })).toMatchObject({
		hybrid: 0,
		absent: 0,
		unverified: 1,
	});
});

test("only selects a configured endpoint for one concrete HTTPS hostname", () => {
	const https = { https_auto_cert: {} };
	const select = (domains: unknown[], listener: Record<string, unknown> = https) =>
		auditListenerConfiguration({ ...listener, domains }, "demo").configuredEndpoint;
	expect(select(["shop.example.test", "SHOP.example.test."])).toBe("https://shop.example.test");
	expect(select(["shop.example.test", "payments.example.test"])).toBeUndefined();
	expect(select(["shop.example.test", "*.example.test"])).toBeUndefined();
	expect(select(["shop.example.test", ""])).toBeUndefined();
	expect(select(["shop.example.test"], { ...https, http: {} })).toBeUndefined();
	expect(select(["shop.example.test"], { https: { port: 8443 } })).toBe("https://shop.example.test:8443");
	expect(select(["shop.example.test"], { https: { port_ranges: "8443" } })).toBe("https://shop.example.test:8443");
	expect(select(["shop.example.test"], { https: { port_ranges: "8443-8444" } })).toBeUndefined();
	expect(select(["shop.example.test"], { https: { port_ranges: "8443", port: 443 } })).toBeUndefined();
});

describe("human TLS target binding", () => {
	const settings = {
		get: (key: string) => {
			if (key === "xcsh.contextAuthority") return "context";
			if (key === "bash.environment")
				return {
					XCSH_API_URL: "https://tenant.example.test",
					XCSH_API_TOKEN: "synthetic",
					XCSH_NAMESPACE: "apps",
				};
		},
	};
	const record = (manager: SessionManager, text: string) =>
		manager.appendMessage({ role: "user", content: text, attribution: "user", timestamp: 0 });

	test("accepts a repeated active namespace and requires evidence for any other namespace", () => {
		const question = "Just tell me what TLS policy shop is configured to use.";
		const args = { loadBalancer: "shop", namespace: "apps", activeNamespace: "apps" };
		expect(clarifyTlsAuditTarget(question, [], args)).toBeUndefined();
		expect(clarifyTlsAuditTarget(question, [], { ...args, namespace: "other" })).toContain("Which XC load balancer");
		expect(clarifyTlsAuditTarget("Check shop in namespace other.", [], args)).toContain("namespace");
		const manager = SessionManager.inMemory();
		record(manager, "I’m looking at shop in namespace other.");
		expect(clarifyTlsAuditTarget("Is my load balancer PQC enabled?", manager.getBranch(), args)).toContain(
			"namespace",
		);
		expect(clarifyTlsAuditTarget(question, [], { ...args, namespace: undefined })).toBeUndefined();
	});

	test("passes the active namespace from the admitted context to the target guard", async () => {
		const session = {
			settings: {
				get(key: string) {
					if (key === "xcsh.contextAuthority") return "context";
					if (key === "bash.environment") return { XCSH_NAMESPACE: "apps" };
				},
			},
			getActiveHumanQuestion: () => "Just tell me what TLS policy shop is configured to use.",
		} as unknown as ToolSession;
		const result = await new TlsAuditTool(session).execute("audit", { loadBalancer: "shop", namespace: "apps" });
		expect(result.details?.clarification).toBeUndefined();
		expect(result.details?.configuration).toMatchObject({ target: "shop", coverage: "unavailable" });
		expect(result.details?.live).toEqual([]);
	});

	test("does not use a repeated active namespace to bypass context-change confirmation", () => {
		const manager = SessionManager.inMemory();
		manager.appendContextChange("first", "tenant-a", "apps");
		record(manager, "I’m looking at shop in apps.");
		manager.appendContextChange("second", "tenant-a", "next");
		const args = { loadBalancer: "shop", namespace: "next", activeNamespace: "next" };
		expect(clarifyTlsAuditTarget("Check that same load balancer again.", manager.getBranch(), args)).toContain(
			"current XC context",
		);
		expect(clarifyTlsAuditTarget("Check shop.", manager.getBranch(), args)).toBeUndefined();
	});

	test("uses the latest explicit DNS name and leaves version numbers out of target selection", () => {
		const manager = SessionManager.inMemory();
		record(manager, "Check first.example.test");
		const question = "What about next.example.test? Does it accept TLS 1.0 and 1.1?";
		expect(
			clarifyTlsAuditTarget(question, manager.getBranch(), {
				endpoint: parseAuditEndpoint("https://next.example.test"),
			}),
		).toBeUndefined();
		expect(
			clarifyTlsAuditTarget(question, manager.getBranch(), {
				endpoint: parseAuditEndpoint("https://first.example.test"),
			}),
		).toContain("Which HTTPS URL");
	});

	test("uses a single user-named load balancer from the active branch until its XC context changes", () => {
		const manager = SessionManager.inMemory();
		manager.appendContextChange("lab", "tenant-a", "apps");
		const binding = record(manager, "I'm looking at shop in apps.");
		record(manager, "Is my load balancer PQC enabled?");
		const args = { loadBalancer: "shop", namespace: "apps" };
		expect(clarifyTlsAuditTarget("Is my load balancer PQC enabled?", manager.getBranch(), args)).toBeUndefined();
		manager.appendContextChange("lab-new", "tenant-a", "next");
		expect(clarifyTlsAuditTarget("Check that same load balancer again.", manager.getBranch(), args)).toContain(
			"current XC context",
		);
		expect(clarifyTlsAuditTarget("Check shop in apps.", manager.getBranch(), args)).toBeUndefined();
		manager.branch(binding);
		expect(clarifyTlsAuditTarget("Is my load balancer PQC enabled?", manager.getBranch(), args)).toBeUndefined();
	});

	test("returns one question before configuration or listener work for ambiguous or invented targets", async () => {
		const manager = SessionManager.inMemory();
		const ambiguous = record(manager, "I'm comparing shop and payments.");
		const question = "Does it use PQC?";
		const session = {
			settings,
			getActiveHumanQuestion: () => question,
			getSessionManager: () => manager,
		} as unknown as ToolSession;
		const tool = new TlsAuditTool(session);
		const result = await tool.execute("audit", { loadBalancer: "shop", verifyListener: true });
		expect(result.details).toMatchObject({ live: [], clarification: "Which XC load balancer should I audit?" });
		expect(result.details?.configuration).toBeUndefined();
		manager.branch(ambiguous);
		const invented = await tool.execute("audit", { endpoint: "https://invented.example.test" });
		expect(invented.details?.live).toEqual([]);
		expect(invented.details?.configuration).toBeUndefined();
		expect(invented.details?.clarification).toContain("Which");
	});

	test("binds a requested listener selection without carrying the earlier configuration scope", () => {
		const manager = SessionManager.inMemory();
		record(manager, "Is shop PQC-ready?");
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "audit",
			toolName: "tls_audit",
			content: [{ type: "text", text: tlsListenerSelectionQuestion }],
			details: {
				schemaVersion: 1,
				clarification: tlsListenerSelectionQuestion,
				configuration: { target: "apps/shop" },
			},
			isError: false,
			timestamp: 0,
		});
		const question = "Verify shop.example.test:8443.";
		record(manager, question);
		const endpoint = parseAuditEndpoint("https://shop.example.test:8443");
		expect(resumesTlsListenerSelection(question, manager.getBranch(), endpoint, "shop")).toBe(true);
		expect(resumesTlsListenerSelection(question, manager.getBranch(), endpoint, "payments")).toBe(false);
		expect(resumesTlsListenerSelection("Verify payments.example.test.", manager.getBranch(), endpoint, "shop")).toBe(
			false,
		);
		const both = "Read the config for shop and verify shop.example.test:8443.";
		expect(resumesTlsListenerSelection(both, manager.getBranch(), endpoint, "shop")).toBe(false);
		record(manager, "What are certificates?");
		record(manager, question);
		expect(resumesTlsListenerSelection(question, manager.getBranch(), endpoint, "shop")).toBe(false);
	});

	test("requires a direct origin to occur as an explicit URL in the current turn", () => {
		const args = {
			loadBalancer: "shop",
			origin: parseAuditEndpoint("https://origin.example.test:8443"),
		};
		expect(
			clarifyTlsAuditTarget("Compare shop with its backend at https://origin.example.test:8443.", [], args),
		).toBeUndefined();
		expect(clarifyTlsAuditTarget("Check shop and its backend.", [], args)).toContain("explicit HTTPS origin URL");
		expect(clarifyTlsAuditTarget("Check shop and origin.example.test:8443.", [], args)).toContain(
			"explicit HTTPS origin URL",
		);
	});
});
