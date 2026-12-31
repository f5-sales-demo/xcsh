import { describe, expect, spyOn, test } from "bun:test";
import * as dns from "node:dns/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, getBundledModel } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import * as natives from "@f5-sales-demo/pi-natives";
import { Settings } from "../src/config/settings";
import { createAgentSessionFixture as createAgentSession } from "../src/sdk";
import { captureNextContextExecution, runWithContextExecution } from "../src/services/context-execution";
import type { TlsAuditReport } from "../src/services/tls-audit";
import { barePqcBalancer, tlsRemediationIntent } from "../src/services/tls-audit-target";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { tlsAuditView } from "../src/tools/tls-audit";
import { authenticatedFixtureContext } from "./context-fixture";
import matrix from "./fixtures/tls-audit-evidence-matrix.json";

type Scenario = {
	id: string;
	split: string;
	fixture: string;
	tools?: string[];
	turns: ({ action: string } | { prompt: string; expect: string; target?: string; namespace?: string })[];
};

const bareName = "edge-auto-cert";
const listenerHosts = Array.from(
	{ length: 11 },
	(_, index) => `host-${index.toString().padStart(2, "0")}.example.test`,
);
const wildcardDomains = Array.from({ length: 5 }, (_, index) => `*.branch-${index}.example.test`);
const cases: Scenario[] = [
	...matrix.cases,
	{
		id: "compound-listener-remediation",
		split: "regression",
		fixture: "remediation",
		turns: [
			{ prompt: "List the load balancers", expect: "inventory" },
			{
				prompt:
					"Is edge-auto-cert PQC compliant? Verify its certificate and HTTPS, check HSTS and HTTP redirect, and tell me if it requires a client certificate.",
				expect: "compound",
				target: bareName,
			},
			{
				prompt: "Is edge-auto-cert PQC compliant, and does it enforce HSTS, redirect HTTP and require mTLS?",
				expect: "compound",
				target: bareName,
			},
			{ action: "bookmark" },
			{ prompt: "Verify the TLS remediation.", expect: "still-failing", target: bareName },
			{ action: "revise" },
			{
				prompt: "Verify the TLS remediation. Configuration only, no probes.",
				expect: "restricted-remediation",
				target: bareName,
			},
			{ prompt: "Now verify the TLS remediation live.", expect: "remediated", target: bareName },
			{ action: "branch" },
			{ action: "replace" },
			{ prompt: "Verify the TLS remediation.", expect: "changed-listener", target: bareName },
			{ action: "context" },
			{ prompt: "Verify the TLS remediation.", expect: "clarify" },
		],
	},
	{
		id: "inventory-to-bare-pqc-target",
		split: "regression",
		fixture: "multi-host",
		turns: [
			{ prompt: "List the load balancers", expect: "inventory" },
			{ prompt: "is edge-auto-cert  PQC compliant", expect: "all-listeners", target: bareName },
			{
				prompt: "Is edge-auto-cert PQC compliant? Configuration only, no probes.",
				expect: "configuration",
				target: bareName,
			},
		],
	},
];
const policyField = "spec.https.tls_parameters.tls_config";
const highPolicy = { default_security: {} };
const lowerPolicy = { custom_security: { min_version: "TLSv1_2", max_version: "TLSv1_2" } };
const configurationAnswers: Record<string, string> = {
	high: "The configured High policy permits TLS 1.2 through TLS 1.3.",
	tls12: "The configured policy caps the listener at TLS 1.2 and excludes TLS 1.3.",
	conflicting: "The available configuration does not establish whether the listener permits TLS 1.3.",
	unknown: "The available configuration does not establish whether the listener permits TLS 1.3.",
	http: "The load balancer is configured for HTTP.",
	denied: "The load balancer configuration read did not establish whether the listener permits TLS 1.3.",
};
const zeroNetwork = { dns: 0, tls: 0, https: 0 };
const fixtureAddress = "192.0.1.2";

test.each([
	"Verify its certificate or check another listener.",
	"Verify its certificate and the HTTPS endpoint https://other.example.test.",
	"Verify its certificate. Then update the TLS policy.",
])("a separate sentence with another target or a write stays unbound: %s", followUp => {
	expect(barePqcBalancer(`Is ${bareName} PQC compliant? ${followUp}`)).toBeUndefined();
});

test("an explicit live follow-up requests remediation verification", () => {
	expect(tlsRemediationIntent("Now verify the TLS remediation live.")).toBe(true);
});

test.each([
	"Now verify the TLS remediation live on other.example.test.",
	"Now verify the TLS remediation live and apply the changes.",
])("a live remediation request with another target or a write does not use the prior audit: %s", question => {
	expect(tlsRemediationIntent(question)).toBe(false);
});

for (const mode of ["progressive", "eager"] as const) {
	describe(`TLS evidence intent (${mode})`, () => {
		for (const scenario of cases) {
			test(`${scenario.split}: ${scenario.id}`, async () => {
				const dir = await mkdtemp(join(tmpdir(), "xcsh-tls-intent-"));
				const auth = await AuthStorage.create(join(dir, "auth.db"));
				auth.setRuntimeApiKey("openai", "synthetic-model-key");
				let namespace = "demo-app";
				let revision = "1";
				let uidSuffix = "";
				const restrictedProtocol = () =>
					scenario.fixture === "tls12" || (scenario.fixture === "remediation" && revision === "1");
				let manager = SessionManager.create(dir, join(dir, "sessions"));
				let bookmark: string | null = null;
				const settings = Settings.isolated({
					"context.loadingMode": mode,
					"xcsh.contextAuthority": "context",
					"bash.environment": {
						XCSH_CONTEXT_NAME: "fixture",
						XCSH_API_URL: "https://tenant.example.test",
						XCSH_API_TOKEN: "synthetic-api-token",
						XCSH_NAMESPACE: namespace,
						XCSH_TENANT: "example-corp",
					},
				});
				const contextService = authenticatedFixtureContext(settings, join(dir, "contexts"));
				// The fixture owns the verified selection while the journal is reopened.
				const create = () =>
					runWithContextExecution(
						captureNextContextExecution(settings),
						async () =>
							(
								await createAgentSession({
									cwd: dir,
									agentDir: dir,
									settings,
									contextService,
									authStorage: auth,
									sessionManager: manager,
									model: getBundledModel("openai", "gpt-4o-mini"),
									toolNames: scenario.tools,
									skipPythonPreflight: true,
									disableExtensionDiscovery: true,
									extensions: [],
									skills: [],
									contextFiles: [],
									promptTemplates: [],
									slashCommands: [],
									enableLsp: false,
								})
							).session,
					);

				const operations: string[] = [];
				const network = { ...zeroNetwork };
				const probedAuthorities: string[] = [];
				const inventoryPaths = [
					"/api/config/namespaces/demo-app/http_loadbalancers",
					"/api/config/namespaces/demo-app/tcp_loadbalancers",
				];
				const respond: (...args: Parameters<typeof fetch>) => Promise<Response> = async (input, init) => {
					const url = new URL(String(input));
					expect(url.origin).toBe("https://tenant.example.test");
					expect(init?.method).toBe("GET");
					operations.push(url.pathname);
					if (inventoryPaths.includes(url.pathname))
						return Response.json({
							items:
								url.pathname === inventoryPaths[0]
									? [
											{ name: bareName, namespace },
											{ name: "shop", namespace },
										]
									: [],
						});
					const match =
						/^\/api\/config\/namespaces\/([a-z-]+)\/http_loadbalancers\/(shop|checkout|edge-auto-cert)$/.exec(
							url.pathname,
						);
					expect(match?.[1]).toBe(namespace);
					if (scenario.fixture === "denied") return new Response(null, { status: 403 });
					const tls_config = restrictedProtocol()
						? lowerPolicy
						: scenario.fixture === "conflicting"
							? { ...highPolicy, medium_security: {} }
							: scenario.fixture === "unknown"
								? { custom_security: { max_version: "TLS_AUTO" } }
								: highPolicy;
					const domains = scenario.fixture === "batch" ? listenerHosts : [`${match![2]}.example.test`];
					return Response.json({
						metadata: { name: match![2], namespace },
						system_metadata: { tenant: "example-corp", uid: `uid-${namespace}-${match![2]}${uidSuffix}` },
						resource_version: revision,
						spec: {
							domains: scenario.fixture === "multi-host" ? [...listenerHosts, ...wildcardDomains] : domains,
							advertise_on_public_default_vip: {},
							...(scenario.fixture === "remediation"
								? {
										https_auto_cert: { tls_config, no_mtls: {}, add_hsts: true, http_redirect: true },
										round_robin: {},
									}
								: scenario.fixture === "multi-host"
									? {
											https_auto_cert: { port: 8443, tls_config },
											default_route_pools: [{ pool: { name: "private-origin", namespace } }],
										}
									: scenario.fixture === "http"
										? { http: {} }
										: { https: { tls_parameters: { tls_config } } }),
						},
					});
				};
				const api = spyOn(globalThis, "fetch").mockImplementation(
					Object.assign(respond, { preconnect: fetch.preconnect }),
				);
				const resolve = async (host: string, options: { all: boolean }) => {
					expect(host).toEndWith(".example.test");
					expect(options.all).toBe(true);
					network.dns++;
					if (scenario.fixture === "dns-failure") throw new Error("Synthetic DNS failure");
					return [{ address: fixtureAddress, family: 4 }];
				};
				const resolver = spyOn(dns, "lookup").mockImplementation(resolve as unknown as typeof dns.lookup);
				const probe = spyOn(natives, "tlsAuditAddress").mockImplementation(async request => {
					expect(request.address).toBe(fixtureAddress);
					expect(request.verifyHttps).toBe(true);
					if (scenario.fixture === "remediation") expect(request.headers).toBe(true);
					probedAuthorities.push(`${request.host}:${request.port}`);
					network.tls++;
					if (restrictedProtocol())
						return {
							address: request.address,
							sni: request.host,
							client: "Synthetic TLS 1.2",
							handshakes: [
								{
									offer: "TLS 1.2",
									status: "negotiated",
									protocol: "TLSv1.2",
									certificateRequested: false,
									clientCertificate: "anonymous accepted",
								},
								{
									offer: "TLS 1.3",
									status: "rejected",
									alert: 70,
									certificateRequested: false,
									clientCertificate: "not requested during handshake",
								},
							],
						};
					network.https++;
					return {
						address: request.address,
						sni: request.host,
						client: "Synthetic hybrid TLS",
						certificate: {
							trustBundle: "Synthetic CA",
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
								certificateRequested: false,
								clientCertificate: "anonymous accepted",
							},
						],
						headers: {
							status: "observed",
							httpsStatus: 200,
							hsts: request.headers,
							redirect: request.headers ? "same-host 301" : "not tested",
						},
					};
				});

				let session: Awaited<ReturnType<typeof create>> | undefined;
				try {
					// auditEndpoint dynamically imports the same native module. Keep the fixture off the wire.
					expect((await import("@f5-sales-demo/pi-natives")).tlsAuditAddress).toBe(probe);
					session = await create();
					for (const turn of scenario.turns) {
						if ("action" in turn) {
							switch (turn.action) {
								case "revise":
									revision = "2";
									break;
								case "replace":
									uidSuffix = "-replacement";
									break;
								case "context":
									namespace = "example-other";
									settings.override("bash.environment", {
										...settings.get("bash.environment"),
										XCSH_NAMESPACE: namespace,
									});
									manager.appendContextChange("other-context", "example-corp", namespace);
									break;
								case "bookmark":
									bookmark = manager.getLeafId();
									break;
								case "branch":
									manager.branch(bookmark!);
									await session.dispose();
									session = await create();
									break;
								case "resume": {
									const file = manager.getSessionFile()!;
									await session.dispose();
									manager = await SessionManager.open(file);
									session = await create();
									break;
								}
							}
							continue;
						}
						const start = session.messages.length;
						const prompt = turn.prompt;
						const kind = turn.expect;
						const initial = operations.length;
						Object.assign(network, zeroNetwork);
						probedAuthorities.length = 0;
						let requests = 0;
						session.agent.streamFn = (model, context) => {
							const stream = new AssistantMessageEventStream();
							const first = requests++ === 0;
							const discovery = first && kind === "discover" && mode === "progressive";
							const tool = context.tools?.find(item => item.name === "search_tool_bm25");
							const response: AssistantMessage = {
								role: "assistant",
								api: model.api,
								provider: model.provider,
								model: model.id,
								content:
									discovery && tool
										? [
												{
													type: "toolCall",
													id: "lookup",
													name: tool.name,
													arguments: { query: "tls_audit", limit: 1 },
												},
											]
										: [
												{
													type: "text",
													text:
														kind === "disabled" ? "TLS audit unavailable." : "Tool discovery complete.",
												},
											],
								stopReason: discovery && tool ? "toolUse" : "stop",
								usage: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									totalTokens: 0,
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
								},
								timestamp: Date.now(),
							};
							stream.push({
								type: "done",
								reason: response.stopReason as "stop" | "toolUse",
								message: response,
							});
							return stream;
						};
						await session.prompt(prompt);
						const messages = session.messages.slice(start);
						const calls = messages.flatMap(message =>
							message.role === "assistant" ? message.content.filter(part => part.type === "toolCall") : [],
						);
						const results = messages.filter(message => message.role === "toolResult");
						if (kind === "inventory") {
							expect(calls.map(call => ({ name: call.name, arguments: call.arguments }))).toEqual([
								{ name: "xcsh_api", arguments: { method: "GET", paths: inventoryPaths, fresh: true } },
							]);
							expect(results).toHaveLength(1);
							expect(results[0]!.isError).toBe(false);
							expect(JSON.stringify(results[0]!.content)).toContain(bareName);
							expect(operations.slice(initial)).toEqual(inventoryPaths);
							expect(network).toEqual(zeroNetwork);
							continue;
						}
						const target = turn.target ?? "shop";
						const exactPath = `/api/config/namespaces/${namespace}/http_loadbalancers/${target}`;
						expect(namespace).toBe(turn.namespace ?? (kind === "clarify" ? namespace : "demo-app"));
						const audit = !["discover", "disabled"].includes(kind);
						const compound = ["compound", "still-failing", "remediated"].includes(kind);
						const verify =
							compound || ["fresh", "unavailable", "batch", "all-listeners", "changed-listener"].includes(kind);
						const liveCount =
							kind === "all-listeners"
								? listenerHosts.length
								: kind === "batch"
									? 10
									: Number(verify && kind !== "changed-listener");
						const read = audit && kind !== "clarify" && kind !== "remaining";
						expect(operations.slice(initial)).toEqual(read ? [exactPath] : []);
						expect(network).toEqual({
							dns: liveCount,
							tls: scenario.fixture === "dns-failure" ? 0 : liveCount,
							https: scenario.fixture === "dns-failure" || restrictedProtocol() ? 0 : liveCount,
						});
						if (!audit) {
							expect(calls.map(call => call.name)).toEqual(
								kind === "discover" && mode === "progressive" ? ["search_tool_bm25"] : [],
							);
							continue;
						}

						expect(calls.map(call => call.name)).toEqual(["tls_audit"]);
						expect(calls[0]!.arguments).toEqual(
							kind === "clarify"
								? {}
								: kind === "remaining"
									? { listenerContinuation: "continue" }
									: {
											loadBalancer: target,
											namespace,
											...(verify ? { verifyListener: true } : {}),
											...(compound || kind === "changed-listener" ? { headers: true, mtls: true } : {}),
										},
						);
						expect(results).toHaveLength(1);
						expect(results[0]!.isError).toBe(false);
						const report = results[0]!.details as TlsAuditReport;
						const last = messages.at(-1);
						const answer =
							last?.role === "assistant"
								? last.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("")
								: "";
						if (kind === "clarify") {
							expect(report.clarification).toBeTruthy();
							expect(answer).toBe(report.clarification!);
							expect(answer.match(/\?/g)).toHaveLength(1);
							continue;
						}
						expect(report.configuration?.target).toBe(`${namespace}/${target}`);
						expect(report.clarification).toBeUndefined();
						expect(report.configurationRequests ?? []).toEqual(
							read ? [{ path: exactPath, status: scenario.fixture === "denied" ? 403 : 200 }] : [],
						);
						expect(report.live).toHaveLength(liveCount);
						expect(!!report.reusedListenerEvidence).toBe(kind === "reused");
						if (kind === "changed-listener") {
							expect(report.remediationVerification).toBe("inconclusive");
							expect(report.listenerCapture).toBeUndefined();
							expect(answer).toContain("original scoped listener");
						} else if (kind === "restricted-remediation") {
							expect(report.evidenceMode).toBe("configuration");
							expect(report.remediationVerification).toBe("inconclusive");
							expect(report.listenerCapture).toBeUndefined();
							expect(answer).toContain("Remediation remains unverified");
						} else if (compound) {
							expect(report.checks).toEqual({ headers: true, mtls: true });
							expect(report.live.map(row => row.target)).toEqual([`${bareName}.example.test`]);
							if (kind === "remediated") {
								expect(report.readiness?.verdict).toBe("yes");
								expect(report.remediationVerification).toBe("verified");
								expect(answer).toContain("Remediation verified");
								expect(answer).toContain("HSTS Active");
								expect(answer).toContain("HTTP redirect same-host 301");
								expect(answer).toContain("mTLS Anonymous connection accepted");
							} else {
								expect(report.readiness?.verdict).toBe("no");
								expect(report.configuration?.remediation?.path).toBe("spec.https_auto_cert.tls_config");
								expect(answer).toContain("protocol-version alert");
								if (kind === "still-failing") expect(report.remediationVerification).toBe("still failing");
							}
						} else if (kind === "all-listeners") {
							const authorities = listenerHosts.map(host => `${host}:8443`);
							expect(probedAuthorities.toSorted()).toEqual(authorities);
							expect(report.live.map(row => row.target)).toEqual(authorities);
							expect(report.listenerBatch?.remaining).toEqual([]);
							expect(report.readiness?.verdict).toBe("unqualified");
							expect(answer).toStartWith("Audit incomplete.");
							for (const authority of authorities) expect(answer).toContain(authority);
							for (const domain of wildcardDomains) expect(answer).toContain(domain);
							expect(answer).toContain("X25519MLKEM768");
						} else if (kind === "configuration") {
							expect(report.evidenceMode).toBe("configuration");
							const expected = configurationAnswers[scenario.fixture] ?? configurationAnswers.high!;
							expect(answer).toStartWith(expected);
							expect(report.readiness).toBeUndefined();
							expect(report.listenerCapture).toBeUndefined();
							const collapsed = JSON.stringify(tlsAuditView(report, false));
							const expanded = JSON.stringify(tlsAuditView(report, true));
							expect(collapsed).toContain(expected);
							const expectedPolicyField =
								scenario.fixture === "multi-host" ? "spec.https_auto_cert.tls_config" : policyField;
							for (const fragment of [exactPath, "TLS policy source", expectedPolicyField]) {
								expect(collapsed).not.toContain(fragment);
								if (fragment === exactPath || !["http", "denied"].includes(scenario.fixture))
									expect(expanded).toContain(fragment);
							}
						} else if (kind === "fresh" || kind === "reused") {
							const verdict = scenario.fixture === "tls12" ? "no" : "yes";
							expect(report.readiness?.verdict).toBe(verdict);
							expect(answer).toStartWith(verdict === "yes" ? "Yes." : "No.");
							if (kind === "reused") expect(answer).toContain("No new probes were sent");
							if (verdict === "no") expect(answer).toContain("protocol-version alert");
						} else if (kind === "uncertainty" || kind === "unavailable") {
							expect(report.readiness?.verdict).toBe("unqualified");
							expect(answer).toStartWith("Audit incomplete.");
						} else if (kind === "remaining") {
							expect(report.listenerBatch?.remaining).toEqual(["https://host-10.example.test"]);
						}
					}
				} finally {
					probe.mockRestore();
					resolver.mockRestore();
					api.mockRestore();
					await session?.dispose();
					auth.close();
					await rm(dir, { recursive: true, force: true });
				}
			}, 45_000);
		}
	});
}
