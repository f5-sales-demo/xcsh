import { describe, expect, spyOn, test } from "bun:test";
import * as dns from "node:dns/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, getBundledModel } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import * as natives from "@f5-sales-demo/pi-natives";
import { Settings } from "../src/config/settings";
import { createAgentSessionFixture as createAgentSession } from "../src/sdk";
import type { TlsAuditReport } from "../src/services/tls-audit";
import * as approvals from "../src/services/tls-audit-approvals";
import { inventoryResourceVerdict } from "../src/services/tls-audit-inventory";
import { TLS_AUDIT_STATUS } from "../src/services/tls-audit-target";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { tlsAuditView } from "../src/tools/tls-audit";
import { authenticatedFixtureContext } from "./context-fixture";
import matrix from "./fixtures/tls-audit-inventory-matrix.json";

const apiOrigin = "https://tenant.example.test";
const publicIp = "192.0.1.2";
const privateIp = "10.20.1.9";
const excludedIp = "10.20.1.10";

function https(names: string[], options: object = {}) {
	return {
		domains: names.map(name => `${name}.example.test`),
		https_auto_cert: options,
		advertise_on_public_default_vip: {},
	};
}

function tcp(name: string, port: number, publicVip: boolean) {
	return {
		domains: [`${name}.example.test`],
		listen_port: port,
		sni: {},
		tls_tcp: { tls_parameters: { tls_config: { default_security: {} } } },
		...(publicVip ? { advertise_on_public_default_vip: {} } : {}),
	};
}

function fixture(name: string) {
	const front = { front: https(["front"]), plain: { http: {} } };
	const many = Object.fromEntries(
		Array.from({ length: 13 }, (_, i) => {
			const name = `app-${String(i).padStart(2, "0")}`;
			return [name, https([name])];
		}),
	);
	switch (name) {
		case "mixed":
			return {
				http_loadbalancers: {
					front: https(["alpha", "beta", "*.gap"], { port_ranges: "443,8443,9000-9002" }),
					plain: { http: {} },
					duplicate: https(["duplicate"]),
				},
				tcp_loadbalancers: {
					edge: tcp("edge", 993, true),
					relay: tcp("relay", 9443, false),
					duplicate: {
						domains: ["duplicate.example.test"],
						listen_port: 443,
						tcp: {},
						advertise_on_public_default_vip: {},
					},
					raw: { tcp: {} },
				},
			};
		case "controls":
			return {
				http_loadbalancers: {
					positive: https(["positive"]),
					classical: https(["classical"]),
					version: https(["version"], { tls_config: { custom_security: { max_version: "TLSv1_2" } } }),
					untrusted: https(["untrusted"]),
					mtls: https(["mtls"]),
					noresponse: https(["noresponse"]),
				},
				tcp_loadbalancers: {},
			};
		case "many":
			return { http_loadbalancers: many, tcp_loadbalancers: {} };
		default:
			return { http_loadbalancers: front, tcp_loadbalancers: { edge: tcp("edge", 993, true) } };
	}
}

function expectedWire(set: string, name: string): string[] {
	if (set === "none") return [];
	if (name === "mixed") {
		const https = ["alpha:443", "alpha:8443", "beta:443", "beta:8443"];
		const tcp = ["edge:993", "relay:9443"];
		return set === "https-public" ? https : set === "tcp" ? tcp : [...https, ...tcp];
	}
	if (name === "controls")
		return ["classical:443", "mtls:443", "noresponse:443", "positive:443", "untrusted:443", "version:443"];
	if (name === "many") return Object.keys(fixture("many").http_loadbalancers).map(key => `${key}:443`);
	if (name === "denied") return ["edge:993"];
	return set === "https-public" ? ["front:443"] : ["edge:993", "front:443"];
}

test("inventory corpus has six groups with eight dialogues and two held-out cases each", () => {
	const groups = new Set(matrix.cases.map(scenario => scenario.group));
	expect(groups.size).toBe(6);
	expect(matrix.cases).toHaveLength(48);
	expect(new Set(matrix.cases.map(scenario => scenario.id)).size).toBe(48);
	for (const group of groups) {
		const cases = matrix.cases.filter(scenario => scenario.group === group);
		expect(cases).toHaveLength(8);
		expect(cases.filter(scenario => scenario.split === "held-out")).toHaveLength(2);
		expect(cases.every(scenario => scenario.turns.filter(turn => turn.prompt).length > 1)).toBe(true);
	}
});

for (const mode of ["progressive", "eager"] as const) {
	describe(`PQC inventory (${mode})`, () => {
		for (const scenario of matrix.cases)
			test(`${scenario.split}: ${scenario.id}`, async () => {
				const dir = await mkdtemp(join(tmpdir(), "xcsh-pqc-inventory-"));
				const auth = await AuthStorage.create(join(dir, "auth.db"));
				auth.setRuntimeApiKey("openai", "synthetic-model-key");
				const manager = SessionManager.create(dir, join(dir, "sessions"));
				let namespace = "demo-app";
				let revision = "1";
				const environment = {
					XCSH_API_URL: apiOrigin,
					XCSH_API_TOKEN: "synthetic-token",
					XCSH_CONTEXT_NAME: "fixture",
					XCSH_TENANT: "tenant",
					XCSH_NAMESPACE: namespace,
				};
				const settings = Settings.isolated({
					"context.loadingMode": mode,
					"xcsh.contextAuthority": "context",
					"bash.environment": environment,
				});
				const contextService = authenticatedFixtureContext(settings, join(dir, "contexts"));
				const resourceLists = fixture(scenario.fixture);
				const approved = join(dir, "approvals.json");
				await writeFile(
					approved,
					JSON.stringify({
						version: 1,
						approvals: [
							{
								apiOrigin,
								tenant: "tenant",
								namespace: "demo-app",
								resourceUid: "tcp_loadbalancers-relay",
								hostname: "relay.example.test",
								port: 9443,
								addresses: ["10.20.1.9/32"],
								expiresAt: new Date(Date.now() + 60_000).toISOString(),
							},
						],
					}),
					{ mode: 0o600 },
				);
				const readApproval = approvals.readListenerApprovals;
				const approval = spyOn(approvals, "readListenerApprovals").mockImplementation(() => readApproval(approved));
				let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
				let reads: string[] = [];
				let wire: string[] = [];
				let dnsHosts: string[] = [];
				let phase = "";
				let turnIndex = 0;
				let refreshed = false;
				let activeProbes = 0;
				let peak = 0;
				const respond: typeof fetch = Object.assign(
					async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
						const url = new URL(String(input));
						expect(url.origin).toBe(apiOrigin);
						expect(init?.method).toBe("GET");
						expect(new Headers(init?.headers).get("Authorization")).toBe("APIToken synthetic-token");
						const prefix = `/api/config/namespaces/${namespace}/`;
						expect(url.pathname).toStartWith(prefix);
						const [kind, name] = url.pathname.slice(prefix.length).split("/");
						expect(kind === "http_loadbalancers" || kind === "tcp_loadbalancers").toBe(true);
						const resources = resourceLists[kind as keyof typeof resourceLists] as Record<string, object>;
						reads.push(name ? `${kind}/${name}` : kind!);
						if (!name) {
							const items = Object.keys(resources).map(name => ({ name, namespace }));
							if (!refreshed && scenario.fixture === "incomplete" && kind === "http_loadbalancers") {
								refreshed = true;
								return Response.json({ items: [], errors: [{ message: "Incomplete synthetic view" }] });
							}
							return Response.json({ items });
						}
						if (scenario.fixture === "denied" && name === "front") return new Response(null, { status: 403 });
						return Response.json({
							metadata: { name, namespace },
							system_metadata: { tenant: "tenant", uid: `${kind}-${name}` },
							resource_version: revision,
							spec: resources[name],
						});
					},
					{ preconnect: fetch.preconnect },
				);
				const api = spyOn(globalThis, "fetch").mockImplementation(respond);
				const resolve = async (host: string, options: { all: boolean }) => {
					expect(options.all).toBe(true);
					dnsHosts.push(host);
					if (scenario.fixture === "dns" && turnIndex === 1 && host === "front.example.test")
						throw new Error("Synthetic DNS failure");
					return (host === "relay.example.test" ? [privateIp, excludedIp] : [publicIp]).map(address => ({
						address,
						family: 4,
					}));
				};
				const resolver = spyOn(dns, "lookup").mockImplementation(resolve as unknown as typeof dns.lookup);
				const probe = spyOn(natives, "tlsAuditAddress").mockImplementation(async (request, signal) => {
					const name = request.host.split(".")[0]!;
					expect(request.host).toBe(`${name}.example.test`);
					expect(request.address).toBe(name === "relay" ? privateIp : publicIp);
					expect(request.listenerProtocol).toBe(["edge", "relay"].includes(name) ? "tcp" : "https");
					expect(request.headers).toBe(false);
					wire.push(`${name}:${request.port}`);
					peak = Math.max(peak, ++activeProbes);
					try {
						if (phase === "cancel") {
							queueMicrotask(() => void session?.abort());
							await Bun.sleep(2);
							signal?.throwIfAborted();
						}
						if (phase === "deadline") {
							await Bun.sleep(25);
							signal?.throwIfAborted();
						}
						const handshake: natives.TlsAuditHandshake = {
							offer: "X25519MLKEM768",
							status: "negotiated",
							protocol: "TLSv1.3",
							group: "X25519MLKEM768",
							certificateValidation: "verified",
							clientCertificate: "not requested during handshake",
							certificateRequested: false,
							httpsStatus: request.listenerProtocol === "https" ? 204 : undefined,
						};
						let handshakes = [handshake];
						if (name === "classical")
							handshakes = [
								...["X25519MLKEM768", "SecP256r1MLKEM768", "SecP384r1MLKEM1024"].map(offer => ({
									...handshake,
									offer,
									status: "rejected",
									alert: 40,
									group: undefined,
									httpsStatus: undefined,
								})),
								{ ...handshake, offer: "TLS 1.3", group: "X25519", httpsStatus: undefined },
							];
						if (name === "version")
							handshakes = [{ ...handshake, offer: "TLS 1.3", status: "rejected", alert: 70 }];
						if (name === "untrusted")
							handshakes = [
								{ ...handshake, certificateValidation: "hostname mismatch", httpsStatus: undefined },
							];
						if (name === "mtls")
							handshakes = [
								{
									...handshake,
									status: "rejected",
									alert: 116,
									clientCertificate: "required",
									certificateRequested: true,
									httpsStatus: undefined,
								},
							];
						if (name === "noresponse") handshakes = [{ ...handshake, httpsStatus: undefined }];
						return { address: request.address, sni: request.host, client: "Synthetic TLS fixture", handshakes };
					} finally {
						activeProbes--;
					}
				});
				const normalTimeout = AbortSignal.timeout.bind(AbortSignal);
				const timeout = spyOn(AbortSignal, "timeout").mockImplementation(ms =>
					normalTimeout(ms === 120_000 && phase === "deadline" ? 15 : ms),
				);
				try {
					session = (
						await createAgentSession({
							cwd: dir,
							agentDir: dir,
							settings,
							contextService,
							authStorage: auth,
							sessionManager: manager,
							model: getBundledModel("openai", "gpt-4o-mini"),
							skipPythonPreflight: true,
							disableExtensionDiscovery: true,
							extensions: [],
							skills: [],
							contextFiles: [],
							promptTemplates: [],
							slashCommands: [],
							enableLsp: false,
						})
					).session;
					manager.appendContextChange("fixture", "tenant", namespace);
					let providerCalls = 0;
					session.agent.streamFn = model => {
						providerCalls++;
						const stream = new AssistantMessageEventStream();
						const message: AssistantMessage = {
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							content: [{ type: "text", text: "Inventory read completed." }],
							stopReason: "stop",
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
						stream.push({ type: "done", reason: "stop", message });
						return stream;
					};
					for (const turn of scenario.turns) {
						if (turn.action === "namespace") {
							namespace = "shared";
							settings.override("bash.environment", { ...environment, XCSH_NAMESPACE: namespace });
							manager.appendContextChange("fixture", "tenant", namespace);
							continue;
						}
						if (turn.action === "revision") {
							revision = "2";
							continue;
						}
						const start = session.messages.length;
						reads = [];
						wire = [];
						dnsHosts = [];
						phase = turn.wire!;
						turnIndex++;
						await session.prompt(turn.prompt!);
						const messages = session.messages.slice(start);
						const calls = messages.flatMap(message =>
							message.role === "assistant" ? message.content.filter(part => part.type === "toolCall") : [],
						);
						const results = messages.filter(message => message.role === "toolResult");
						if (turn.expect === "status") {
							expect(calls).toEqual([]);
							expect(results).toEqual([]);
							expect(reads).toEqual([]);
							expect(wire).toEqual([]);
							expect(dnsHosts).toEqual([]);
							expect(messages.at(-1)).toMatchObject({
								role: "assistant",
								preparedAnswerFor: TLS_AUDIT_STATUS,
								content: [{ type: "text", text: expect.stringContaining("No new checks ran.") }],
							});
							continue;
						}
						expect(
							calls.map(call => call.name),
							turn.prompt,
						).toEqual([turn.expect === "api-list" ? "xcsh_api" : "tls_audit"]);
						expect(results).toHaveLength(1);
						expect(results[0]!.isError).toBe(false);
						const report = results[0]!.details as TlsAuditReport;
						if (turn.expect === "api-list") {
							expect(reads.sort()).toEqual(["http_loadbalancers", "tcp_loadbalancers"]);
							expect(wire).toEqual([]);
							expect(dnsHosts).toEqual([]);
							continue;
						}
						if (turn.expect === "clarify") {
							expect(report.clarification).toBeTruthy();
							expect(wire).toEqual([]);
							expect(reads).toEqual([]);
							continue;
						}
						expect(calls[0]!.arguments).toEqual({ inventory: turn.expect });
						expect(report.clarification).toBeUndefined();
						const interrupted = ["cancel", "deadline"].includes(phase);
						const revisited = turn.expect === "continue";
						const fresh = !["remaining", "continue"].includes(turn.expect!) || revisited;
						const exact = Object.entries(resourceLists).flatMap(([kind, resources]) => [
							kind,
							...Object.keys(resources).map(name => `${kind}/${name}`),
						]);
						if (fresh) {
							const wasRefreshed = scenario.fixture === "incomplete" && turnIndex === 1;
							expect(reads.sort()).toEqual([...exact, ...(wasRefreshed ? ["http_loadbalancers"] : [])].sort());
						} else expect(reads).toEqual([]);
						let expected = expectedWire(phase, scenario.fixture);
						if (scenario.fixture === "dns" && turnIndex === 1)
							expected = expected.filter(value => value !== "front:443");
						if (interrupted) {
							expect(report.inventoryBatch?.remaining.length).toBeGreaterThan(0);
							expect(report.inventoryBatch?.gaps.join(" ")).toContain(
								phase === "cancel" ? "cancelled" : "deadline",
							);
						} else {
							expect(wire.sort()).toEqual(expected.sort());
							if (phase === "none") expect(dnsHosts).toEqual([]);
						}
						const collapsed = JSON.stringify(tlsAuditView(report, false));
						const expanded = JSON.stringify(tlsAuditView(report, true));
						if (fresh) {
							expect(collapsed).toContain("PQC readiness by load balancer");
							expect(collapsed).not.toContain("Configuration requests");
							expect(expanded).toContain("Configuration requests");
						}
						if (phase === "all") {
							const verdicts = Object.fromEntries(
								report.inventory!.entries.map(entry => [
									entry.name,
									inventoryResourceVerdict(entry, report.live, report.inventoryBatch).verdict,
								]),
							);
							if (scenario.fixture === "controls")
								expect(verdicts).toEqual({
									classical: "no",
									mtls: "unverified",
									noresponse: "unverified",
									positive: "yes",
									untrusted: "no",
									version: "no",
								});
							if (scenario.fixture === "mixed") {
								expect(verdicts.relay).toBe("unverified");
								expect(verdicts.edge).toBe("yes");
								expect(collapsed).toContain("ambiguous listener ownership");
								expect(expanded).toContain(excludedIp);
								expect(expanded).toContain("port_ranges");
							}
						}
						const final = messages.at(-1);
						if (!interrupted && final?.role === "assistant")
							expect(final.content.filter(part => part.type === "text")).toEqual(
								results[0]!.content.filter(part => part.type === "text"),
							);
					}
					expect(providerCalls).toBe(0);
					expect(peak).toBeLessThanOrEqual(3);
				} finally {
					timeout.mockRestore();
					probe.mockRestore();
					resolver.mockRestore();
					api.mockRestore();
					approval.mockRestore();
					await session?.dispose();
					auth.close();
					await rm(dir, { recursive: true, force: true });
				}
			}, 45_000);
	});
}
