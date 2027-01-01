import { describe, expect, spyOn, test } from "bun:test";
import * as dns from "node:dns/promises";
import type { TlsAuditHandshake } from "@f5-sales-demo/pi-natives";
import { ResourceClient } from "@f5-sales-demo/pi-resource-management";
import { type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme, theme } from "../src/modes/theme/theme";
import * as tlsAudit from "../src/services/tls-audit";
import {
	auditListenerConfiguration,
	auditOriginConfiguration,
	classifyPqc,
	isPublicAuditAddress,
	parseAuditEndpoint,
	readAuditConfiguration,
	type TlsAuditReport,
} from "../src/services/tls-audit";
import * as tlsInventory from "../src/services/tls-audit-inventory";
import { qualifyTlsReadiness } from "../src/services/tls-audit-readiness";
import { renderPreparedTlsAuditAnswer, summarizeTlsAudit } from "../src/services/tls-audit-summary";
import {
	clarifyTlsAuditTarget,
	identifiesDirectTlsOrigin,
	otherTlsAuthority,
	preparedTlsAuditArguments,
	requestsTlsAudit,
	resumesTlsListenerSelection,
	tlsListenerSelectionQuestion,
} from "../src/services/tls-audit-target";
import * as tlsUpstream from "../src/services/tls-audit-upstream";
import { SessionManager } from "../src/session/session-manager";
import type { ToolSession } from "../src/tools";
import { TlsAuditTool, tlsAuditPresentation, tlsAuditView } from "../src/tools/tls-audit";

test("reads only the named listener policy without resolving an endpoint", async () => {
	const question =
		"Is the load balancer `shop` configured for TLS 1.3 and hybrid PQC? Use only the selected namespace configuration. Do not send traffic.";
	const manager = SessionManager.inMemory();
	const settings = {
		get: (key: string) =>
			key === "bash.environment"
				? {
						XCSH_API_URL: "https://tenant.example.test",
						XCSH_API_TOKEN: "fixture-token",
						XCSH_NAMESPACE: "apps",
					}
				: undefined,
	};
	const api = spyOn(globalThis, "fetch").mockResolvedValue(
		Response.json({
			metadata: { name: "shop", namespace: "apps" },
			spec: {
				domains: ["shop.example.test"],
				https: { tls_parameters: { tls_config: { default_security: {} } } },
				advertise_on_public_default_vip: {},
				default_route_pools: [{ pool: { name: "shop-origin", namespace: "apps" } }],
			},
		}),
	);
	const resolve = spyOn(dns, "lookup").mockRejectedValue(new Error("Unexpected endpoint resolution"));
	try {
		const args = preparedTlsAuditArguments(question, manager.getBranch(), "apps");
		manager.appendMessage({ role: "user", content: question, timestamp: Date.now() });
		const result = await new TlsAuditTool({
			settings,
			getActiveHumanQuestion: () => question,
			getSessionManager: () => manager,
		} as unknown as ToolSession).execute("audit", args);
		expect(resolve).not.toHaveBeenCalled();
		expect(args).toEqual({ loadBalancer: "shop", namespace: "apps" });
		expect(api).toHaveBeenCalledTimes(1);
		expect(result.details?.configurationRequests).toEqual([
			{ path: "/api/config/namespaces/apps/http_loadbalancers/shop", status: 200 },
		]);
		expect(result.details?.live).toEqual([]);
		expect(result.details?.clarification).toBeUndefined();
		expect(renderPreparedTlsAuditAnswer(result.details!)).toBe(
			"The configured High policy permits TLS 1.2 through TLS 1.3. The configuration leaves hybrid PQC negotiation unverified.",
		);
		const field = "spec.https.tls_parameters.tls_config.default_security";
		expect(JSON.stringify(tlsAuditView(result.details!, false))).not.toContain(field);
		const expanded = JSON.stringify(tlsAuditView(result.details!, true));
		expect(expanded).toContain(field);
		expect(expanded).toContain("HTTP 200");
		expect(expanded).toContain(tlsAudit.f5TlsReference);
	} finally {
		resolve.mockRestore();
		api.mockRestore();
	}
});

describe("binary TLS readiness qualification", () => {
	const authorities = ["shop.example.test", "payments.example.test"];
	const field = "spec.https_auto_cert.tls_config";
	const observed = (authority: string): TlsAuditReport["live"][number] => ({
		scope: "Client to listener",
		target: authority,
		coverage: "observed",
		resolved: 1,
		httpsCheck: true,
		gaps: [],
		addresses: [
			{
				address: "192.0.2.1",
				sni: authority,
				client: "OpenSSL",
				certificate: {
					trustBundle: "fixture CA",
					served: [],
					verified: [],
					validation: "verified",
					trusted: true,
					hostnameMatches: true,
					timeValid: true,
					serverPurpose: true,
					ocsp: "unknown",
					chainTruncated: false,
					chainOrdered: true,
				},
				handshakes: [
					{
						offer: "Authenticated HTTPS headers",
						status: "negotiated",
						protocol: "TLSv1.3",
						group: "X25519MLKEM768",
						clientCertificate: "anonymous accepted",
						certificateRequested: false,
					},
				],
				headers: { status: "observed", httpsStatus: 200, hsts: false, redirect: "not tested" },
			},
		],
	});
	const report = (): TlsAuditReport => ({
		schemaVersion: 1,
		live: authorities.map(observed),
		findings: [],
		references: [],
		configurationRequests: [{ path: "/api/config/namespaces/apps/http_loadbalancers/shop", status: 200 }],
		configuration: {
			scope: "XC configuration",
			target: "apps/shop",
			schemaVersion: "fixture",
			coverage: "observed",
			listener: [{ path: `${field}.tls13_policy`, value: "permitted" }],
			policyEvidence: { path: field, selection: "inherited", value: "High", reference: "https://example.test" },
			configurationDomains: authorities,
			probeEndpoints: authorities.map(name => `https://${name}`),
			pools: [],
			gaps: [],
		},
	});

	for (const variant of [
		"yes",
		"no",
		"missing",
		"tenant",
		"api",
		"session",
		"branch",
		"context",
		"recreated",
		"revision",
		"policy",
		"port",
		"certificate",
		"read-failure",
		"incomplete",
		"legacy",
		"newer-incomplete",
	] as const) {
		test(`reuses only matching named listener evidence without probing (${variant})`, async () => {
			const manager = SessionManager.inMemory();
			const record = (session: SessionManager, content: string) =>
				session.appendMessage({ role: "user", content, timestamp: Date.now() });
			let activeManager = manager;
			let question = "Is the load balancer `shop` PQC compliant?";
			let policy = variant === "no" ? { custom_security: { max_version: "TLSv1_2" } } : {};
			let uid = "listener-uid";
			let revision = "revision-1";
			let tenant = "test-tenant";
			let port = 443;
			let apiUrl = "https://test-tenant.example.test";
			let certVersion = "cert-revision-1";
			let status = 200;
			let incomplete = variant === "incomplete";
			const tlsConfig = () => ({ tls_config: policy });
			const request = async (input: Parameters<typeof fetch>[0]) => {
				if (String(input).endsWith("/api/config/namespaces/apps/certificates/shop-cert"))
					return Response.json({
						metadata: { name: "shop-cert", namespace: "apps" },
						system_metadata: { tenant, uid: "cert-uid" },
						resource_version: certVersion,
						spec: {},
					});
				expect(String(input)).toEndWith("/api/config/namespaces/apps/http_loadbalancers/shop");
				return Response.json(
					{
						metadata: { name: "shop", namespace: "apps" },
						system_metadata: { tenant, uid },
						resource_version: revision,
						spec: {
							domains: authorities,
							...(variant === "certificate"
								? {
										https: {
											port,
											tls_cert_params: { ...tlsConfig(), certificates: [{ name: "shop-cert" }] },
										},
									}
								: { https_auto_cert: { ...tlsConfig(), port } }),
							advertise_on_public_default_vip: {},
						},
					},
					{ status },
				);
			};
			const api = spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(request, { preconnect: fetch.preconnect }),
			);
			const probe = spyOn(tlsAudit, "auditEndpoint").mockImplementation(async endpoint => {
				const live = observed(endpoint.authority);
				if (variant === "no") {
					const address = live.addresses[0]!;
					address.certificate = { ...address.certificate!, trusted: false, validation: "untrusted" };
					address.handshakes = [
						{ ...address.handshakes[0]!, offer: "TLS 1.2", protocol: "TLSv1.2", group: "X25519" },
						{
							offer: "TLS 1.3",
							status: "rejected",
							alert: 70,
							clientCertificate: "not requested during handshake",
							certificateRequested: false,
						},
					];
				}
				if (incomplete && endpoint.authority === authorities[1]) live.addresses = [];
				return live;
			});
			const inventory = spyOn(tlsInventory, "probeInventoryBatch").mockResolvedValue([]);
			const upstream = spyOn(tlsUpstream, "auditUpstreamConnection").mockRejectedValue(
				new Error("Unexpected upstream probe"),
			);
			const tool = new TlsAuditTool({
				settings: {
					get: (key: string) =>
						key === "bash.environment"
							? {
									XCSH_API_URL: apiUrl,
									XCSH_API_TOKEN: "fixture-token",
									XCSH_NAMESPACE: "apps",
								}
							: undefined,
				},
				getActiveHumanQuestion: () => question,
				getSessionManager: () => activeManager,
			} as unknown as ToolSession);
			try {
				const before = record(manager, question);
				if (variant !== "missing") {
					const prior = await tool.execute("fresh", { loadBalancer: "shop", verifyListener: true });
					expect(prior.details?.live).toHaveLength(2);
					const message = {
						role: "toolResult" as const,
						toolCallId: "fresh",
						toolName: "tls_audit",
						content: prior.content,
						isError: false,
						timestamp: Date.now(),
						details: {
							...prior.details,
							...(variant === "legacy" ? { listenerCapture: undefined } : {}),
						},
					};
					manager.appendMessage(message);
					if (variant === "newer-incomplete") {
						incomplete = true;
						record(manager, question);
						const newer = await tool.execute("newer", { loadBalancer: "shop", verifyListener: true });
						manager.appendMessage({ ...message, toolCallId: "newer", details: newer.details });
					}
					if (variant === "session") {
						activeManager = SessionManager.inMemory();
						activeManager.appendMessage(message);
					}
				}
				if (variant === "branch") manager.branch(before);
				if (variant === "recreated") uid = "different-uid";
				if (variant === "revision") revision = "revision-2";
				if (variant === "api") apiUrl = "https://test-tenant.other.example.test";
				if (variant === "tenant") tenant = "different-tenant";
				if (variant === "policy") policy = { custom_security: { max_version: "TLSv1_2" } };
				if (variant === "port") port = 8443;
				if (variant === "certificate") certVersion = "cert-revision-2";
				if (variant === "read-failure") status = 403;
				question += " Do not probe anything.";
				record(activeManager, question);
				if (variant === "context") manager.appendContextChange("reselected", tenant, "apps");
				probe.mockClear();
				api.mockClear();
				const result = await tool.execute("restricted", {
					loadBalancer: "shop",
					verifyListener: true,
					headers: true,
					inventory: "verify-all",
					originEndpoint: "https://origin.example.test",
					routePath: "/checkout",
					verifyUpstream: true,
				});
				expect(probe).not.toHaveBeenCalled();
				expect(inventory).not.toHaveBeenCalled();
				expect(upstream).not.toHaveBeenCalled();
				expect(api).toHaveBeenCalledTimes(variant === "certificate" ? 2 : 1);
				const evidence = result.details!;
				expect(evidence.live).toEqual([]);
				const answer = renderPreparedTlsAuditAnswer(evidence);
				if (variant === "yes" || variant === "no") {
					expect(evidence.readiness?.verdict).toBe(variant);
					expect(answer).toContain("No new probes");
					const reused = evidence.reusedListenerEvidence!;
					expect(answer).toContain(reused.capturedAt);
					expect(JSON.stringify(tlsAuditView(evidence, false))).toContain(reused.capturedAt);
					expect(JSON.stringify(tlsAuditView(evidence, true))).toContain("Reused listener observations");
					if (variant === "no") {
						expect(answer).toContain("protocol-version alert");
						expect(answer).toContain("Serve the full certificate chain");
					}
				} else {
					expect(evidence.readiness?.verdict).toBe("unqualified");
					expect(evidence.reusedListenerEvidence).toBeUndefined();
				}
			} finally {
				upstream.mockRestore();
				inventory.mockRestore();
				probe.mockRestore();
				api.mockRestore();
			}
		});
	}
	test("requires a verified hybrid HTTPS response at every configured authority and sampled address", () => {
		const evidence = report();
		expect(qualifyTlsReadiness(evidence).verdict).toBe("yes");
		expect(qualifyTlsReadiness({ ...evidence, live: evidence.live.slice(0, 1) }).verdict).toBe("unqualified");
		evidence.live[1]!.resolved = 2;
		expect(qualifyTlsReadiness(evidence).verdict).toBe("unqualified");
		evidence.live[1]!.resolved = 1;
		evidence.live[1]!.addresses[0]!.handshakes[0]!.group = "X25519";
		expect(qualifyTlsReadiness(evidence).verdict).toBe("unqualified");
	});

	test("requires the verified listener policy to permit TLS 1.3 as well as live hybrid negotiation", () => {
		const evidence = report();
		const configuration = evidence.configuration!;
		for (const value of ["excluded", "unknown"]) {
			configuration.listener = [{ path: `${field}.tls13_policy`, value }];
			expect(qualifyTlsReadiness(evidence).verdict, value).toBe("unqualified");
		}
		configuration.listener = [];
		expect(qualifyTlsReadiness(evidence).verdict).toBe("unqualified");
		configuration.listener = [{ path: "spec.https.tls_cert_params.tls_config.tls13_policy", value: "permitted" }];
		expect(qualifyTlsReadiness(evidence).verdict).toBe("unqualified");
		configuration.listener = [{ path: `${field}.tls13_policy`, value: "permitted" }];
		configuration.policyEvidence = {
			...configuration.policyEvidence!,
			path: `${field}.default_security`,
			selection: "configured",
		};
		const readiness = qualifyTlsReadiness(evidence);
		expect(readiness.verdict).toBe("yes");
		expect(renderPreparedTlsAuditAnswer({ ...evidence, readiness })).toContain("F5 SaaS release notes");
	});

	test("binds a TLS 1.2 rejection and the remediation to the configured version cap", () => {
		const evidence = report();
		const max = `${field}.custom_security.max_version`;
		evidence.configuration!.policyEvidence = {
			path: `${field}.custom_security`,
			value: "Custom (TLSv1_2 to TLSv1_2)",
			selection: "configured",
			reference: "xcsh://api-catalog/http-loadbalancers",
		};
		evidence.configuration!.listener = [
			{ path: max, value: "TLSv1_2" },
			{ path: `${field}.tls13_policy`, value: "excluded" },
		];
		evidence.live[0]!.addresses[0]!.headers = undefined;
		evidence.live[0]!.addresses[0]!.handshakes = [
			{ offer: "TLS 1.3", status: "rejected", alert: 70, clientCertificate: "unknown", certificateRequested: false },
			{
				offer: "TLS 1.2",
				status: "negotiated",
				protocol: "TLSv1.2",
				clientCertificate: "anonymous accepted",
				certificateRequested: false,
			},
		];
		const readiness = qualifyTlsReadiness(evidence);
		expect(readiness.verdict).toBe("no");
		expect(readiness.failures[0]).toMatchObject({
			evidence: expect.stringContaining(max),
			remediation: expect.stringContaining("TLSv1_3"),
		});
		expect(renderPreparedTlsAuditAnswer({ ...evidence, readiness })).toStartWith("No.");
		expect(qualifyTlsReadiness({ ...evidence, configurationRequests: [] }).verdict).toBe("unqualified");
	});

	test("uses the live certificate-required alert when another offer records only the request", () => {
		const evidence = report();
		const mtls = "spec.https_auto_cert.use_mtls";
		evidence.configuration!.listener = [
			{ path: mtls, value: "Configured" },
			{ path: `${mtls}.client_certificate_optional`, value: "Disabled" },
		];
		const address = evidence.live[0]!.addresses[0]!;
		address.headers = { status: "unavailable", hsts: false, redirect: "not tested" };
		address.handshakes[0]!.certificateRequested = true;
		address.handshakes[0]!.clientCertificate = "requested";
		address.handshakes.unshift({
			offer: "Modern",
			status: "rejected",
			protocol: "TLSv1.3",
			group: "X25519MLKEM768",
			clientCertificate: "required",
			certificateRequested: true,
			alert: 116,
		});
		const readiness = qualifyTlsReadiness(evidence);
		expect(readiness).toMatchObject({
			verdict: "no",
			failures: [
				{ control: "mtls", evidence: expect.stringContaining("116"), remediation: expect.stringContaining(mtls) },
			],
		});
		const optional = evidence.configuration!.listener[1]!;
		optional.value = "Enabled";
		expect(qualifyTlsReadiness(evidence).verdict).toBe("unqualified");
		optional.value = "Disabled";
		address.headers = { ...address.headers, status: "observed", httpsStatus: 200 };
		expect(qualifyTlsReadiness(evidence).failures).toEqual([]);
		address.headers = { status: "unavailable", hsts: false, redirect: "not tested" };
		address.handshakes.shift();
		expect(qualifyTlsReadiness(evidence).verdict).toBe("unqualified");
	});
});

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

test("renders complete saved audit decisions and technical expansion across F5 Red themes and widths", async () => {
	const hybrid = {
		offer: "Modern",
		status: "negotiated",
		protocol: "TLSv1.3",
		group: "X25519MLKEM768",
		clientCertificate: "not requested during handshake",
		certificateRequested: false,
	};
	const leaf = {
		sha256: "a".repeat(64),
		publicKey: "RSA 2048",
		signature: "sha256WithRSAEncryption",
		notBefore: "2025-01-01",
		notAfter: "2027-01-01",
	};
	const report: TlsAuditReport = {
		schemaVersion: 1,
		checks: { headers: true, mtls: true },
		live: [
			{
				scope: "Client to listener",
				target: "audit.test",
				coverage: "partial",
				gaps: ["Sampled 4 of 5 resolved addresses."],
				resolved: 5,
				addresses: [
					{
						address: "192.0.2.1",
						sni: "audit.test",
						client: "OpenSSL 3.6.3",
						handshakes: [hybrid],
						certificate: {
							trustBundle: "Fixture trust",
							served: [leaf],
							verified: [],
							validation: "unable to get local issuer certificate",
							trusted: false,
							hostnameMatches: true,
							timeValid: true,
							serverPurpose: true,
							ocsp: "Not captured",
							chainTruncated: false,
							chainOrdered: false,
						},
						headers: { status: "unauthenticated HTTPS", redirect: "HTTPS upgrade", hsts: false },
					},
					{
						address: "2001:db8::1",
						client: "OpenSSL 3.6.3",
						handshakes: [{ ...hybrid, group: undefined, protocol: undefined, status: "timeout" }],
					},
					{
						address: "192.0.2.2",
						client: "OpenSSL 3.6.3",
						handshakes: [
							{
								...hybrid,
								status: "rejected",
								clientCertificate: "required",
								certificateRequested: true,
								alert: 116,
							},
							{
								...hybrid,
								offer: "TLS 1.1",
								status: "client unsupported",
								group: undefined,
								protocol: undefined,
							},
						],
					},
					{
						address: "2001:db8::2",
						client: "OpenSSL 3.6.3",
						handshakes: [
							...["X25519MLKEM768", "SecP256r1MLKEM768", "SecP384r1MLKEM1024"].map(offer => ({
								...hybrid,
								offer,
								status: "rejected",
								group: undefined,
								protocol: undefined,
							})),
							{ ...hybrid, offer: "TLS 1.3", status: "rejected", group: undefined, protocol: undefined },
						],
					},
				],
			},
			{
				scope: "Direct origin",
				target: "origin.audit.test:8443",
				coverage: "observed",
				gaps: [],
				resolved: 1,
				addresses: [{ address: "198.51.100.21", client: "OpenSSL 3.6.3", handshakes: [hybrid] }],
			},
		],
		configuration: {
			scope: "XC configuration",
			target: "demo/audit",
			coverage: "observed",
			schemaVersion: "fixture-schema",
			listener: auditListenerConfiguration(
				{
					https_auto_cert: { tls_config: { default_security: {} }, add_hsts: true },
				},
				"demo",
			).evidence,
			configurationDomains: [
				"audit.test",
				"second.audit.test",
				"third.audit.test",
				"fourth-audit-domain-for-a-long-listener-name.subdomain.example.test",
			],
			pools: [
				{
					name: "private-origin",
					namespace: "demo",
					paths: ["spec.default_route_pools[0].pool"],
					evidence: auditOriginConfiguration({ use_tls: { skip_server_verification: {} } }),
				},
				{
					name: "verified-origin",
					namespace: "demo",
					paths: ["spec.default_route_pools[1].pool"],
					evidence: auditOriginConfiguration({ use_tls: { volterra_trusted_ca: {}, sni: "origin.audit.test" } }),
				},
			],
			gaps: [],
		},
		configurationScope: { tenant: "example-tenant", namespaces: ["demo"], tenantWide: false },
		configurationRequests: [{ path: "/api/config/namespaces/demo/http_loadbalancers/audit", status: 200 }],
		upstreamTelemetry: {
			scope: "XC to origin",
			coverage: "unverified",
			reason: "Correlated origin telemetry required.",
		},
		findings: [
			...["192.0.2.1", "192.0.2.2"].map(address => ({
				id: "TLS_LEGACY_CIPHER",
				severity: "medium" as const,
				scope: "Client to listener" as const,
				evidence: `${address} accepted TLS_RSA_WITH_AES_128_CBC_SHA.`,
				guidance: "Prefer AEAD suites.",
			})),
			...["Rotation due", "Chain order", "Review HSTS", "Review client compatibility"].map(evidence => ({
				id: evidence,
				severity: "medium" as const,
				scope: "Client to listener" as const,
				evidence,
				guidance: "Review fixture evidence.",
			})),
		],
		references: ["https://www.rfc-editor.org/rfc/rfc10024.html"],
	};
	const decisionTokens = [
		"Mixed hybrid PQC results",
		"audit.test:443",
		"4 sampled / 5 resolved",
		"1 resolved address unsampled",
		"192.0.2.1",
		"192.0.2.2",
		"2001:db8::1",
		"2001:db8::2",
		"X25519MLKEM768",
		"rejection",
		"client unsupported",
		"timeout",
		"server rejected",
		"Trust failed",
		"Identity matches",
		"RSA 2048",
		"2027-01-01",
		"local issuer certificate",
		"Anonymous connection rejected",
		"HTTPS upgrade",
		"TLS_RSA_WITH_AES_128_CBC_SHA",
		"Rotation due",
		"Chain order",
		"Review HSTS",
		"Review client compatibility",
		"Configured TLS policy",
		"Tenant example-tenant",
		"Namespace demo",
		"Load balancer read: HTTP 200",
		"High",
		"second.audit.test",
		"third.audit.test",
		"fourth-audit-domain",
		"demo/private-origin",
		"Skipped",
		"demo/verified-origin",
		"XC trusted CA",
		"Direct origin",
		"origin.audit.test:8443",
		"198.51.100.21",
		"XC to origin",
		"Correlated origin telemetry",
	];
	for (const { appearance, preset } of [
		{ appearance: "dark", preset: "ascii" },
		{ appearance: "light", preset: "ascii" },
		{ appearance: "dark", preset: "unicode" },
		{ appearance: "light", preset: "unicode" },
	] as const) {
		await initTheme(false, preset, false, undefined, undefined, appearance);
		const { horizontal, teeRight, teeLeft } = theme.boxSharp;
		const dividerTitles = (rows: string[]) =>
			rows
				.slice(1, -1)
				.map(Bun.stripANSI)
				.filter(row => row.startsWith(teeRight + horizontal) && row.endsWith(horizontal + teeLeft))
				.map(row => row.split(" ").slice(1, -1).join(" "));
		const scopes = ["XC configuration", "Client to listener", "Direct origin", "XC to origin"];
		const component = new ToolExecutionComponent("tls_audit", {}, {}, undefined, {
			requestRender() {},
		} as TUI);
		component.updateResult({ content: [{ type: "text", text: "Audit" }], details: report });
		for (const width of [44, 75, 108, 154, 44]) {
			component.setExpanded(false);
			const preview = component.render(width);
			expect(dividerTitles(preview)).toEqual(scopes);
			const previewRows = preview.map(Bun.stripANSI);
			const listenerIndex = previewRows.findIndex(row => row.includes("Client to listener"));
			expect(previewRows[listenerIndex + 1]).toContain("Result: Mixed hybrid PQC results");
			expect(previewRows.filter(row => row.includes("Client to listener"))).toHaveLength(1);
			const poolIndex = previewRows.findIndex(row => row.includes("Origin pools"));
			expect(poolIndex).toBeGreaterThan(previewRows.findIndex(row => row.includes("XC configuration")));
			expect(poolIndex).toBeLessThan(previewRows.findIndex(row => row.includes("Direct origin")));
			expect(preview.every(line => visibleWidth(line) === width)).toBe(true);
			const compact = Bun.stripANSI(preview.join("\n"))
				.replace(/^[|│] ?|[|│]$/gm, "")
				.replace(/\s+/g, " ");
			for (const token of decisionTokens) expect(compact).toContain(token);
			expect(compact.match(/Prefer AEAD suites/g)).toHaveLength(1);
			expect(compact).not.toMatch(
				/Ctrl\+O|more rows|Handshake matrix|OpenSSL|spec\.default_route_pools|fixture-schema|\/api\/config\//,
			);
			component.setExpanded(true);
			const expanded = component.render(width);
			expect(dividerTitles(expanded)).toEqual(["Arguments", ...scopes, "Technical evidence"]);
			expect(expanded.every(line => visibleWidth(line) === width)).toBe(true);
			const full = Bun.stripANSI(expanded.join("\n"));
			for (const token of [
				"Handshake matrix",
				"116",
				"OpenSSL",
				"fixture-schema",
				"References",
				"Configuration requests",
				"Served chain (wire order)",
				"Trust path (leaf to anchor)",
				"spec.default_route_pools",
			])
				expect(full).toContain(token);
		}
		component.setExpanded(false);
		component.updateResult({
			content: [{ type: "text", text: "Audit" }],
			details: { ...report, live: [], findings: [] },
		});
		const configOnly = Bun.stripANSI(component.render(108).join("\n"));
		expect(configOnly).toContain("Configuration only");
		expect(configOnly).toContain("XC configuration");
		expect(configOnly).not.toMatch(/Client to listener|Direct origin/);
		expect(dividerTitles(component.render(108))).toEqual(["XC configuration", "XC to origin"]);

		const renderReport = (details: TlsAuditReport) => {
			component.updateResult({ content: [{ type: "text", text: "Audit" }], details });
			const rows = component.render(44);
			return { dividers: dividerTitles(rows), text: Bun.stripANSI(rows.join("\n")) };
		};
		const direct = renderReport({
			...report,
			live: [report.live[1]!],
			configuration: undefined,
			upstreamTelemetry: undefined,
		});
		expect(direct.dividers).toEqual(["Direct origin"]);
		expect(direct.text).toContain("Result: Hybrid PQC");
		const unavailable = renderReport({ schemaVersion: 1, live: [], findings: [], references: [] });
		expect(unavailable.dividers).toEqual([]);
		expect(unavailable.text).toContain("TLS audit unavailable");
		const selection = renderReport({
			...report,
			live: [],
			clarification: "Which listener?",
			upstreamTelemetry: undefined,
		});
		expect(selection.dividers).toEqual(["XC configuration"]);
		expect(selection.text).toContain("Listener selection required");
	}
});

test("presents XC custom TLS protocol bounds and cipher suites from the API enum", () => {
	const listener = auditListenerConfiguration(
		{
			https_auto_cert: {
				tls_config: {
					custom_security: {
						min_version: "TLSv1_2",
						max_version: "TLSv1_3",
						cipher_suites: ["TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256"],
					},
				},
			},
		},
		"demo",
	);
	const result = summarizeTlsAudit({
		schemaVersion: 1,
		live: [],
		configuration: {
			scope: "XC configuration",
			target: "demo/custom",
			coverage: "observed",
			schemaVersion: "fixture",
			listener: listener.evidence,
			gaps: [],
			pools: [],
		},
		findings: [],
		references: [],
	});
	expect(result.config?.values["Configured TLS policy"]).toBe(
		"Custom · minimum TLS 1.2 · maximum TLS 1.3 · cipher suites: TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256",
	);
});

test("keeps sampled group selection separate from anonymous acceptance on an mTLS listener", () => {
	const unconfirmed = {
		offer: "X25519MLKEM768",
		status: "negotiated",
		protocol: "TLSv1.3",
		group: "X25519MLKEM768",
		clientCertificate: "requested",
		certificateRequested: true,
	};
	const rejected = { ...unconfirmed, offer: "Modern", status: "rejected", clientCertificate: "required" };
	const present = (...handshakes: TlsAuditHandshake[]) =>
		summarizeTlsAudit({
			schemaVersion: 1,
			live: [
				{
					scope: "Client to listener",
					target: "mtls.test",
					coverage: "observed",
					resolved: 1,
					addresses: [{ address: "192.0.2.1", client: "fixture", handshakes }],
					gaps: [],
				},
			],
			findings: [],
			references: [],
		});
	const rejectedAudit = present(
		rejected,
		unconfirmed,
		{ ...rejected, offer: "TLS 1.3" },
		{ ...unconfirmed, offer: "Classical fallback", group: "X25519" },
	);
	expect(rejectedAudit.headline).toContain("Hybrid PQC selected before mTLS rejection");
	expect(rejectedAudit.listener?.addresses[0]?.values).toMatchObject({
		PQC: "X25519MLKEM768 selected before mTLS rejection",
		"Classical fallback": "TLS 1.3 · X25519 · anonymous acceptance unverified",
		"TLS versions": expect.stringContaining("1.3 client certificate required"),
		mTLS: "Anonymous connection rejected",
	});
	const unconfirmedAudit = present(unconfirmed);
	expect(unconfirmedAudit.headline).toContain("Hybrid PQC selected · anonymous acceptance unverified");
	expect(unconfirmedAudit.listener?.addresses[0]?.values["TLS versions"]).toContain(
		"1.3 anonymous acceptance unverified",
	);
	const tls12 = present({
		...unconfirmed,
		offer: "Modern",
		protocol: "TLSv1.2",
		status: "rejected",
		alert: 40,
	});
	expect(tls12.listener?.addresses[0]?.values.mTLS).toBe("Anonymous connection rejected after certificate request");
	expect(present({ ...unconfirmed, clientCertificate: "anonymous accepted" }).headline).toContain(
		"Hybrid PQC negotiated",
	);
	const headerProbe = {
		...unconfirmed,
		offer: "Authenticated HTTPS headers",
		clientCertificate: "anonymous accepted",
	};
	const modernRequest = { ...unconfirmed, offer: "Modern" };
	expect(present(modernRequest, headerProbe).listener?.addresses[0]?.values).toMatchObject({
		mTLS: "Anonymous connection accepted",
		PQC: "X25519MLKEM768",
	});
	expect(present(rejected, headerProbe).listener?.addresses[0]?.values.mTLS).toBe(
		"Anonymous client accepted for HTTPS headers and rejected in the modern probe",
	);
	const classical = { ...unconfirmed, group: "X25519", certificateRequested: false, clientCertificate: "unknown" };
	expect(
		present({ ...classical, offer: "Modern" }, { ...classical, offer: "Classical fallback" }).listener?.addresses[0]
			?.values["Classical fallback"],
	).toBe("TLS 1.3 · X25519 · accepted in mixed and classical-only offers");
});

test("treats provider-supplied blank optional arguments as omitted", async () => {
	const session = {
		settings: { get: (key: string) => (key === "xcsh.loginAuthority" ? "profile" : undefined) },
	} as unknown as ToolSession;
	const args = { endpoint: "", originEndpoint: "", loadBalancer: "sample", namespace: " " };
	const report = await new TlsAuditTool(session).execute("audit", args);
	expect(report.details?.live).toEqual([]);
	expect(report.details?.configuration?.target).toBe("sample");
	expect(report.content[0]).toMatchObject({
		type: "text",
		text: expect.stringContaining("XC configuration\nResource · sample"),
	});
	expect(report.content[0]).not.toMatchObject({ text: expect.stringContaining("already visible") });
	const interactive = await new TlsAuditTool({ ...session, hasUI: true }).execute("audit", args);
	expect(interactive.content[0]).toMatchObject({ text: expect.stringContaining("already visible") });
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

test("plans each concrete public authority and retains exclusions and effective policy", () => {
	const result = auditListenerConfiguration(
		{
			https_auto_cert: { port: 8443, tls_config: null, no_mtls: {} },
			advertise_on_public_default_vip: {},
			domains: ["shop.example.test", "PAYMENTS.example.test.", "SHOP.example.test", "*.private.example.test"],
		},
		"demo",
	);
	expect(result.probeEndpoints).toEqual(["https://payments.example.test:8443", "https://shop.example.test:8443"]);
	expect(result.gaps.join("\n")).toContain("*.private.example.test");
	expect(result.policyEvidence).toMatchObject({
		path: "spec.https_auto_cert.tls_config",
		selection: "inherited",
		value: "High · TLS 1.2 through TLS 1.3",
	});
	const conflicting = auditListenerConfiguration(
		{
			https_auto_cert: { tls_config: { custom_security: { max_version: "TLSv1_2" }, default_security: {} } },
		},
		"demo",
	);
	expect(conflicting.policyEvidence?.selection).toBe("unresolved");
	expect(conflicting.effectivePolicy.tls13).toBe("unknown");
});

test("excludes non-public DNS answers from implicit live verification", () => {
	for (const address of ["127.0.0.1", "10.1.2.3", "100.64.0.1", "169.254.169.254", "192.0.2.1", "224.0.0.1"])
		expect(isPublicAuditAddress({ address, family: 4 })).toBe(false);
	for (const address of ["::1", "::ffff:10.1.2.3", "fc00::1", "fe80::1", "2001:db8::1", "2002::1"])
		expect(isPublicAuditAddress({ address, family: 6 })).toBe(false);
	expect(isPublicAuditAddress({ address: "8.8.8.8", family: 4 })).toBe(true);
	expect(isPublicAuditAddress({ address: "2606:4700:4700::1111", family: 6 })).toBe(true);
});

describe("human TLS target binding", () => {
	test("recognizes an explicitly named direct origin in the listener argument", () => {
		const target = parseAuditEndpoint("https://origin.example.test:8443");
		expect(
			identifiesDirectTlsOrigin("Audit the HTTPS origin at https://origin.example.test:8443 directly.", target),
		).toBe(true);
		expect(identifiesDirectTlsOrigin("Audit direct origin `https://origin.example.test:8443`.", target)).toBe(true);
		expect(identifiesDirectTlsOrigin("Audit the listener at https://origin.example.test:8443.", target)).toBe(false);
		expect(
			identifiesDirectTlsOrigin(
				"Compare https://listener.example.test with origin at https://origin.example.test:8443.",
				target,
			),
		).toBe(false);
	});

	const settings = {
		get: (key: string) => {
			if (key === "xcsh.loginAuthority") return "profile";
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

	test("prepares a clarification for alternatives and reuses a single human-established load balancer", () => {
		const compared = SessionManager.inMemory();
		record(compared, "I’m comparing `shop` and `payments`.");
		expect(preparedTlsAuditArguments("Does it use PQC?", compared.getBranch())).toEqual({});
		const selected = SessionManager.inMemory();
		record(selected, "I’m looking at `shop` in `apps`.");
		expect(preparedTlsAuditArguments("Is my load balancer PQC enabled?", selected.getBranch())).toMatchObject({
			loadBalancer: "shop",
			verifyListener: true,
		});
		expect(requestsTlsAudit("What is PQC and does it replace certificates?", [])).toBe(false);
	});

	test("binds quoted resources and clarifies alternatives before reading configuration", async () => {
		expect(requestsTlsAudit("Is `application` PQC-ready?", [])).toBe(true);
		expect(preparedTlsAuditArguments("Is `application` PQC-ready?", [], "apps")).toEqual({
			loadBalancer: "application",
			namespace: "apps",
			verifyListener: true,
		});
		const question = "Is the load balancer application or checkout PQC compliant?";
		expect(preparedTlsAuditArguments(question, [], "apps")).toEqual({});
		const tool = new TlsAuditTool({ settings, getActiveHumanQuestion: () => question } as unknown as ToolSession);
		const result = await tool.execute("audit", {});
		expect(result.details?.clarification).toContain("Which");
		expect(result.details?.configurationRequests).toBeUndefined();
		expect(result.details?.live).toEqual([]);
	});

	test("answers missing visitor group telemetry without probing", async () => {
		const question = "Show aggregate PQC usage from tlsGroup for the last 24 hours.";
		expect(requestsTlsAudit(question, [])).toBe(true);
		expect(requestsTlsAudit("Can the TLS 1.3 cipher tell us?", [])).toBe(false);
		const tool = new TlsAuditTool({ settings, getActiveHumanQuestion: () => question } as unknown as ToolSession);
		const result = await tool.execute("audit", { endpoint: "https://unused.example.test" });
		expect(result.details?.clientTelemetry).toMatchObject({ coverage: "unavailable" });
		expect(result.details?.live).toEqual([]);
		expect(result.details?.configurationRequests).toBeUndefined();
		expect(renderPreparedTlsAuditAnswer(result.details!)).toBe(result.details?.clientTelemetry?.reason);
	});

	test("binds the authorized route and preserves punctuation inside a quoted path", () => {
		const question = "Verify XC-to-origin TLS for the load balancer shop on route /checkout.";
		expect(preparedTlsAuditArguments(question, [], "apps")).toMatchObject({
			loadBalancer: "shop",
			namespace: "apps",
			routePath: "/checkout",
			verifyUpstream: true,
		});
		expect(preparedTlsAuditArguments(question.replace("/checkout.", "`/checkout.`."), [], "apps")).toMatchObject({
			routePath: "/checkout.",
		});
	});

	test("labels TLS protocol outcomes in the prepared answer", () => {
		const report: TlsAuditReport = {
			schemaVersion: 1,
			configuration: {
				scope: "XC configuration",
				target: "apps/shop",
				schemaVersion: "fixture",
				coverage: "observed",
				listener: [],
				pools: [],
				gaps: [],
			},
			live: [
				{
					scope: "Client to listener",
					target: "shop.example.test",
					coverage: "observed",
					resolved: 1,
					gaps: [],
					addresses: [
						{
							address: "192.0.2.1",
							client: "OpenSSL",
							handshakes: [
								{
									offer: "TLS 1.2",
									protocol: "TLSv1.2",
									status: "negotiated",
									clientCertificate: "anonymous accepted",
									certificateRequested: false,
								},
							],
						},
					],
				},
			],
			findings: [],
			references: [],
		};
		expect(renderPreparedTlsAuditAnswer(report)).toContain("TLS 1.2 accepted");
	});

	test("accepts a repeated active namespace and requires evidence for any other namespace", () => {
		const question = "Just tell me what TLS policy shop is configured to use.";
		const args = { loadBalancer: "shop", namespace: "example-apps", activeNamespace: "example-apps" };
		expect(clarifyTlsAuditTarget(question, [], args)).toBeUndefined();
		expect(clarifyTlsAuditTarget(question, [], { ...args, namespace: "example-other" })).toContain(
			"Which XC load balancer",
		);
		expect(clarifyTlsAuditTarget("Check shop in namespace example-other.", [], args)).toContain("namespace");
		const manager = SessionManager.inMemory();
		record(manager, "I’m looking at shop in namespace example-other.");
		expect(clarifyTlsAuditTarget("Is my load balancer PQC enabled?", manager.getBranch(), args)).toContain(
			"namespace",
		);
		expect(clarifyTlsAuditTarget(question, [], { ...args, namespace: undefined })).toBeUndefined();
	});

	test("passes the active namespace from the admitted context to the target guard", async () => {
		const session = {
			settings: {
				get(key: string) {
					if (key === "xcsh.loginAuthority") return "profile";
					if (key === "bash.environment") return { XCSH_NAMESPACE: "example-apps" };
				},
			},
			getActiveHumanQuestion: () => "Just tell me what TLS policy shop is configured to use.",
		} as unknown as ToolSession;
		const result = await new TlsAuditTool(session).execute("audit", {
			loadBalancer: "shop",
			namespace: "example-apps",
		});
		expect(result.details?.clarification).toBeUndefined();
		expect(result.details?.configuration).toMatchObject({ target: "shop", coverage: "unavailable" });
		expect(result.details?.live).toEqual([]);
	});

	test("does not use a repeated active namespace to bypass context-change confirmation", () => {
		const manager = SessionManager.inMemory();
		manager.appendContextChange("first", "example-tenant", "example-apps");
		record(manager, "I’m looking at shop in example-apps.");
		manager.appendContextChange("second", "example-tenant", "example-next");
		const args = { loadBalancer: "shop", namespace: "example-next", activeNamespace: "example-next" };
		expect(clarifyTlsAuditTarget("Check that same load balancer again.", manager.getBranch(), args)).toContain(
			"current XC login profile",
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

	test("binds the other member of an explicit listener pair after one was selected", () => {
		const manager = SessionManager.inMemory();
		record(manager, "Compare https://first.example.test and https://other.example.test.");
		record(manager, "Check https://first.example.test.");
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "audit",
			toolName: "tls_audit",
			content: [],
			isError: false,
			timestamp: 0,
			details: {
				schemaVersion: 1,
				live: [{ scope: "Client to listener", target: "first.example.test" }],
			},
		});
		const question = "I meant the other one.";
		expect(otherTlsAuthority(question, manager.getBranch())).toBe("other.example.test");
		expect(
			clarifyTlsAuditTarget(question, manager.getBranch(), { endpoint: parseAuditEndpoint("other.example.test") }),
		).toBeUndefined();
		expect(
			clarifyTlsAuditTarget(question, manager.getBranch(), { endpoint: parseAuditEndpoint("first.example.test") }),
		).toContain("Which HTTPS URL");
		manager.appendContextChange("switched", "example-tenant", "different");
		expect(otherTlsAuthority(question, manager.getBranch())).toBeUndefined();
	});

	test("uses a single user-named load balancer from the active branch until its XC login profile changes", () => {
		const manager = SessionManager.inMemory();
		manager.appendContextChange("lab", "example-tenant", "example-apps");
		const binding = record(manager, "I'm looking at shop in example-apps.");
		record(manager, "Is my load balancer PQC enabled?");
		const args = { loadBalancer: "shop", namespace: "example-apps" };
		expect(clarifyTlsAuditTarget("Is my load balancer PQC enabled?", manager.getBranch(), args)).toBeUndefined();
		manager.appendContextChange("lab-new", "example-tenant", "example-next");
		expect(clarifyTlsAuditTarget("Check that same load balancer again.", manager.getBranch(), args)).toContain(
			"current XC login profile",
		);
		expect(clarifyTlsAuditTarget("Check shop in example-apps.", manager.getBranch(), args)).toBeUndefined();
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
