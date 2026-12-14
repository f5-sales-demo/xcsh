import { describe, expect, test } from "bun:test";
import { ResourceClient } from "@f5-sales-demo/pi-resource-management";
import { type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme } from "../src/modes/theme/theme";
import {
	auditListenerConfiguration,
	auditOriginConfiguration,
	parseAuditEndpoint,
	readAuditConfiguration,
	type TlsAuditReport,
} from "../src/services/tls-audit";

import type { ToolSession } from "../src/tools";
import { TlsAuditTool, tlsAuditPresentation } from "../src/tools/tls-audit";

describe("TLS audit input", () => {
	test("keeps the authority and excludes request data from endpoint evidence", () => {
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
	for (const appearance of ["dark", "light"] as const) {
		await initTheme(false, "ascii", false, undefined, undefined, appearance);
		const component = new ToolExecutionComponent("tls_audit", { endpoint: "https://audit.test" }, {}, undefined, {
			requestRender() {},
		} as TUI);
		component.updateResult({ content: [{ type: "text", text: "Audit" }], details: report });
		for (const width of [44, 120]) {
			component.setExpanded(false);
			const preview = component.render(width);
			expect(preview.every(line => visibleWidth(line) === width)).toBe(true);
			const compact = Bun.stripANSI(preview.join("\n"));
			expect(compact).toContain("audit.test");
			expect(compact).toContain("X25519MLKEM768");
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
