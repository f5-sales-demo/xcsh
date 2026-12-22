import { createHash } from "node:crypto";
import type { AgentTool, AgentToolResult, PluginView } from "@f5-sales-demo/pi-agent-core";
import { formatDiff, ResourceClient } from "@f5-sales-demo/pi-resource-management";
import { SingleAttemptTransport } from "@f5-sales-demo/xcsh-f5-core";
import { type Static, Type } from "@sinclair/typebox";
import { captureXcshToolExecution } from "../services/context-execution";
import {
	auditEndpoint,
	type ConfigurationAudit,
	classifyLive,
	type LiveAudit,
	maxTlsAuditTargets,
	parseAuditEndpoint,
	readAuditConfiguration,
	resourceName,
	type TlsAuditReport,
	validAuditRoutePath,
} from "../services/tls-audit";
import { bindListenerEvidence, reuseListenerEvidence, sameRemediationListener } from "../services/tls-audit-evidence";
import {
	auditInventory,
	type InventoryIntent,
	type InventoryKind,
	inventoryKinds,
	inventoryResourceVerdict,
	planInventoryProbes,
	probeInventoryBatch,
	unavailableInventory,
} from "../services/tls-audit-inventory";
import { qualifyTlsReadiness } from "../services/tls-audit-readiness";
import {
	listenerPolicyAnswer,
	readinessStatement,
	remediationVerificationStatement,
	reusedListenerStatement,
	summarizeTlsAudit,
} from "../services/tls-audit-summary";
import {
	barePqcBalancer,
	clarifyTlsAuditTarget,
	explicitTlsAuthority,
	hybridTlsQuestion,
	identifiesDirectTlsOrigin,
	inventoryContextQuestion,
	inventoryKindRestriction,
	inventoryTlsIntent,
	namedTlsContinuation,
	otherTlsAuthority,
	preparedTlsAuditArguments,
	previousTlsInventory,
	priorTlsTarget,
	requestedListenerChecks,
	requestsTlsGroupTelemetry,
	resumesTlsListenerSelection,
	routePathFromQuestion,
	tlsEvidenceMode,
	tlsListenerSelectionQuestion,
	tlsRemediationBaseline,
	tlsRouteIntent,
} from "../services/tls-audit-target";
import { auditUpstreamConnection } from "../services/tls-audit-upstream";
import { assertDelegatedRequest } from "../services/xcsh-delegated-access";
import { formatXcshRequestScope, xcshDisplayPath, xcshRequestScope } from "../services/xcsh-request-scope";
import type { ToolSession } from "./index";

export const TLS_AUDIT_NAME = "tls_audit";
export const TLS_AUDIT_TITLE = "TLS and PQC audit";
const schema = Type.Object(
	{
		clientTelemetry: Type.Optional(
			Type.Boolean({
				description: "Check visitor TLS group telemetry.",
			}),
		),
		inventory: Type.Optional(
			Type.Union(
				[
					Type.Literal("list"),
					Type.Literal("assess"),
					Type.Literal("verify-public"),
					Type.Literal("verify-all"),
					Type.Literal("remaining"),
					Type.Literal("continue"),
				],
				{
					description: "XC load balancer inventory and scoped listener readiness.",
				},
			),
		),
		endpoint: Type.Optional(
			Type.String({
				maxLength: 2048,
				description: "HTTPS listener authority.",
			}),
		),
		loadBalancer: Type.Optional(Type.String({ maxLength: 253, description: "XC HTTP load balancer name." })),
		namespace: Type.Optional(Type.String({ maxLength: 253, description: "XC namespace (defaults to active)." })),
		verifyListener: Type.Optional(
			Type.Boolean({
				description: "Probe configured public HTTPS hostnames.",
			}),
		),
		listenerContinuation: Type.Optional(Type.Union([Type.Literal("continue"), Type.Literal("remaining")])),
		mtls: Type.Optional(
			Type.Boolean({
				description: "Show anonymous-client behavior.",
			}),
		),
		originEndpoint: Type.Optional(Type.String({ maxLength: 2048, description: "Explicit HTTPS origin URL." })),
		routePath: Type.Optional(
			Type.String({
				maxLength: 256,
				description: "User-selected HTTPS GET path.",
			}),
		),
		verifyUpstream: Type.Optional(
			Type.Boolean({
				description: "Probe the selected XC route.",
			}),
		),
		headers: Type.Optional(
			Type.Boolean({
				description: "Check HSTS and HTTP redirects.",
			}),
		),
	},
	{ additionalProperties: false },
);

const references = [
	"https://www.rfc-editor.org/rfc/rfc10024.html",
	"https://www.rfc-editor.org/rfc/rfc9325.html",
	"https://www.rfc-editor.org/rfc/rfc9525.html",
	"https://docs.f5.com/distributed-cloud/reference/tls-reference/",
	"https://docs.f5.com/distributed-cloud/how-to/app-networking/origin-pools/",
];
const severityRank = { high: 0, medium: 1, info: 2 };

type Section = NonNullable<PluginView["sections"]>[number];

function fields(values: Record<string, string>, title?: string, titleStyle?: Section["titleStyle"]): Section {
	return { kind: "fields", title, titleStyle, values, previewFields: "all", layout: "plain" };
}

type AuditRow = { address: string; values: Record<string, string> };

function auditRows(rows: AuditRow[], label: string, columns: string[], width: number): Section[] {
	const table = width >= 72 && rows.length > 1;
	const sections: Section[] = table
		? [
				{
					kind: "table",
					layout: "frameless",
					columns: [{ key: "address", label, maxWidth: 30 }, ...columns.map(key => ({ key }))],
					rows: rows.map(({ address, values }) => ({ address, ...values })),
					previewRows: rows.length,
				},
			]
		: [];
	const groups = new Map<string, { values: AuditRow["values"]; subjects: string[] }>();
	for (const { address, values } of rows) {
		const shown = table
			? Object.fromEntries(Object.entries(values).filter(([key]) => !columns.includes(key)))
			: values;
		if (!Object.keys(shown).length) continue;
		const key = JSON.stringify(shown);
		const group = groups.get(key) ?? { values: shown, subjects: [] };
		group.subjects.push(address);
		groups.set(key, group);
	}
	for (const { values, subjects } of groups.values()) sections.push(fields(values, subjects.join(", ")));
	return sections;
}

function findingsSection(items: string[]): Section[] {
	return items.length ? [{ kind: "list", title: "Findings", items }] : [];
}

function inventorySections(report: TlsAuditReport, expanded: boolean): Section[] {
	const inventory = report.inventory!;
	const scope = report.configurationScope;
	const batch = report.inventoryBatch;
	const rows = inventory.entries.map(entry => ({
		entry,
		...inventoryResourceVerdict(entry, report.live, batch),
	}));
	const sections: Section[] = [
		fields(
			{
				Scope: scope ? formatXcshRequestScope(scope) : inventory.namespace,
				"Configuration coverage": inventory.coverage,
				"Load balancers": String(inventory.entries.length),
				"Live verification": batch
					? `${report.live.filter(row => row.addresses.length).length} authorities observed · ${batch.remaining.length} remaining`
					: "No live handshakes in this turn",
			},
			"Load balancer hybrid TLS readiness",
			"divider",
		),
	];
	const tls = rows.filter(row => row.entry.listener !== "http");
	if (tls.length)
		sections.push({
			kind: "list",
			title: "PQC readiness by load balancer",
			items: tls.map(({ entry, verdict, reasons, authorities }) =>
				[
					`${entry.name} (${entry.kind === "tcp_loadbalancer" ? "TCP" : "HTTP"} load balancer)`,
					verdict === "yes" ? "Yes" : verdict === "no" ? "No" : "Unverified",
					`Policy ${entry.policy ?? "unresolved"}`,
					...reasons,
					...authorities.map(authority => `${authority.label} · ${authority.reasons.join(". ")}`),
				].join(" · "),
			),
		});
	const httpOnly = rows.filter(row => row.entry.listener === "http");
	if (httpOnly.length)
		sections.push({
			kind: "list",
			title: "HTTP-only load balancers",
			items: httpOnly.map(({ entry }) => `${entry.name} · No TLS listener`),
		});
	const gaps = [...inventory.gaps, ...(batch?.gaps ?? [])];
	if (gaps.length) sections.push({ kind: "list", title: "Coverage gaps", items: gaps });
	if (batch?.remaining.length)
		sections.push({
			kind: "list",
			title: "Verification remaining",
			items: batch.remaining.map(({ name, endpoint }) => `${name} · ${endpoint}`),
		});
	sections.push({
		kind: "list",
		items: [
			"Verdicts describe hybrid TLS 1.3 readiness. Formal compliance requires a named standard and verification of its applicable controls.",
		],
	});
	if (expanded) {
		for (const { entry, authorities } of rows) {
			if (entry.fields?.length)
				sections.push({
					kind: "list",
					title: `${entry.name} · configuration fields`,
					items: entry.fields.map(({ path, value }) => `${path} · ${value}`),
				});
			for (const authority of authorities.filter(row => row.addresses.length))
				sections.push({
					kind: "list",
					title: `${entry.name} · ${authority.label} · address results`,
					items: authority.addresses.map(row => `${row.address} · ${row.verdict} · ${row.reason}`),
				});
		}
		for (const live of report.live) {
			const exchanges = live.addresses.flatMap(address =>
				address.handshakes.map(row =>
					[
						address.address,
						row.offer,
						row.status,
						row.protocol,
						row.group,
						row.certificateValidation,
						row.httpsStatus === undefined ? undefined : `HTTPS ${row.httpsStatus}`,
						row.clientCertificate,
						row.alert === undefined ? undefined : `TLS alert ${row.alert}`,
					]
						.filter(Boolean)
						.join(" · "),
				),
			);
			exchanges.push(...(live.addressGaps ?? []).map(({ address, reason }) => `${address} · ${reason}`));
			if (exchanges.length)
				sections.push({ kind: "list", title: `${live.target} · handshake evidence`, items: exchanges });
		}
		if (report.configurationRequests?.length)
			sections.push({
				kind: "list",
				title: "Configuration requests",
				items: report.configurationRequests.map(
					({ path, status }) => `${path} · ${status ? `HTTP ${status}` : "No HTTP response"}`,
				),
			});
	}
	return sections;
}

function auditResourceClient(
	execution: ReturnType<typeof captureXcshToolExecution>,
	namespace: string,
	signal: AbortSignal,
	report: TlsAuditReport,
): ResourceClient | undefined {
	const {
		environment: { XCSH_API_URL: apiUrl, XCSH_API_TOKEN: apiToken },
		delegatedTenant,
	} = execution;
	if (!apiUrl || !apiToken) return;
	const requests: NonNullable<TlsAuditReport["configurationRequests"]> = [];
	report.configurationRequests = requests;
	const transport = new SingleAttemptTransport(
		apiToken,
		signal,
		delegatedTenant ? url => assertDelegatedRequest(apiUrl, url) : undefined,
	);
	return new ResourceClient({
		apiUrl,
		apiToken,
		namespace,
		transport: {
			async request(request) {
				const evidence: (typeof requests)[number] = { path: xcshDisplayPath(new URL(request.url).pathname) };
				requests.push(evidence);
				const response = await transport.request(request);
				evidence.status = response.httpStatus;
				return response;
			},
		},
	});
}

function listenerConfigurationKey(configuration: ConfigurationAudit): string {
	return createHash("sha256")
		.update(JSON.stringify([configuration.target, configuration.probeEndpoints, configuration.listener]))
		.digest("hex");
}

async function probeNamedListeners(
	targets: readonly string[],
	headers: boolean,
	signal?: AbortSignal,
	path?: string,
): Promise<LiveAudit[]> {
	const live: LiveAudit[] = [];
	for (let start = 0; start < targets.length; start += 3) {
		signal?.throwIfAborted();
		const deadline = AbortSignal.timeout(35_000);
		const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
		live.push(
			...(await Promise.all(
				targets.slice(start, start + 3).map(target =>
					auditEndpoint(parseAuditEndpoint(target), "Client to listener", headers, active, signal, {
						publicHttps: true,
						request: path ? { path, id: crypto.randomUUID() } : undefined,
					}),
				),
			)),
		);
	}
	return live;
}

function presentTlsSummary(
	report: TlsAuditReport,
	summary: ReturnType<typeof summarizeTlsAudit>,
	width: number,
	interactive = false,
): Section[] {
	const sections: Section[] = [];
	const { listener, config, origin, upstream } = summary;
	const titleStyle = interactive ? "divider" : undefined;
	const verification = remediationVerificationStatement(report);
	if (verification) sections.push(fields({ Result: verification }, "TLS remediation verification", titleStyle));
	if (report.readiness) {
		const reused = reusedListenerStatement(report);
		sections.push(
			fields(
				{ Result: readinessStatement(report.readiness.verdict), ...(reused ? { Evidence: reused } : {}) },
				"Hybrid TLS readiness",
				titleStyle,
			),
		);
		for (const failure of report.readiness.failures)
			sections.push(fields({ Evidence: failure.evidence, Remediation: failure.remediation }, failure.authority));
	}
	const addLive = (live: NonNullable<typeof listener>, showHeadline = false) => {
		const result = interactive ? [live.pqcVerdict, ...live.observations].join(" · ") : live.headline;
		sections.push(
			fields(interactive || showHeadline ? { Result: result, ...live.values } : live.values, live.title, titleStyle),
			...auditRows(live.addresses, "Address", ["PQC", "TLS versions"], width),
		);
		if (live.gaps.length) sections.push({ kind: "list", title: "Coverage gaps", items: live.gaps });
		if (!report.readiness) sections.push(...findingsSection(live.findings));
	};
	if (config) {
		const values = { ...config.values };
		if (report.configurationScope) {
			const status = report.configurationRequests?.[0]?.status;
			values.Scope = formatXcshRequestScope(report.configurationScope);
			if (report.configurationRequests)
				values["Load balancer read"] = status ? `HTTP ${status}` : "No HTTP response";
		}
		sections.push(fields(values, config.title, titleStyle));
		const route = report.configuration?.route;
		if (route)
			sections.push(
				fields(
					{
						Path: route.path,
						...(route.selection ? { Selection: route.selection } : {}),
						...(route.pool ? { "Configured origin pool": route.pool } : {}),
						...(route.hostRewrite ? { "Configured Host rewrite": route.hostRewrite } : {}),
						...(route.gap ? { Coverage: route.gap } : {}),
					},
					"XC route",
				),
			);
		if (interactive && config.pools.length) sections.push(fields({}, "Origin pools"));
		sections.push(...auditRows(config.pools, "Origin pool", ["TLS", "Server verification"], width));
		if (config.gaps.length) sections.push({ kind: "list", title: "Coverage gaps", items: config.gaps });
		if (!report.readiness) sections.push(...findingsSection(config.findings));
	}
	for (const result of summary.listeners) addLive(result, summary.listeners.length > 1);
	if (origin) addLive(origin, !!listener);
	if (report.listenerBatch)
		sections.push(
			fields({
				"Remaining HTTPS hostnames":
					report.listenerBatch.remaining.map(target => parseAuditEndpoint(target).authority).join(", ") || "None",
			}),
		);
	if (report.compliance) sections.push(fields({ Compliance: report.compliance }));
	if (upstream && (!report.readiness || report.configuration?.route)) {
		const values: Record<string, string> = {
			Verification: upstream.coverage === "observed" ? "Correlated origin event" : "Unverified",
			Evidence: upstream.reason,
		};
		if (upstream.httpStatus) values["Listener HTTPS response"] = String(upstream.httpStatus);
		if (upstream.requestId) values["Probe request ID"] = upstream.requestId;
		const event = upstream.origin;
		if (event) {
			values.Source = event.source;
			values["Origin transport"] = event.transport === "cleartext" ? "Cleartext" : (event.protocol ?? "TLS");
			if (event.group) values["Origin key agreement"] = event.group;
			if (event.cipher) values["Origin cipher"] = event.cipher;
			if (event.sni) values["Origin SNI"] = event.sni;
			if (event.clientIdentity) values["Origin client certificate SHA-256"] = event.clientIdentity;
			if (event.resumed !== undefined) values["Origin session resumed"] = event.resumed ? "Yes" : "No";
		}
		sections.push(fields(values, upstream.scope, titleStyle));
	}
	return sections;
}

function auditSummaryText(report: TlsAuditReport): string {
	const policy = listenerPolicyAnswer(report);
	if (policy) return policy;
	if (report.inventory) {
		const sections = inventorySections(report, false);
		return sections
			.flatMap(section => {
				const title = section.title ? [section.title] : [];
				if (section.kind === "fields")
					return [...title, ...Object.entries(section.values).map(([label, value]) => `${label} · ${value}`)];
				if (section.kind === "list") return [...title, ...section.items];
				return title;
			})
			.join("\n");
	}
	const summary = summarizeTlsAudit(report);
	return [
		summary.headline,
		...presentTlsSummary(report, summary, 0).flatMap(section => {
			const title = section.title ? [section.title] : [];
			if (section.kind === "fields")
				return [...title, ...Object.entries(section.values).map(([label, value]) => `${label} · ${value}`)];
			if (section.kind === "list") return [...title, ...section.items];
			return title;
		}),
	].join("\n");
}

export function tlsAuditView(report: TlsAuditReport, expanded: boolean, width = 0): PluginView {
	if (report.clientTelemetry)
		return {
			sections: [
				fields(
					{ Coverage: report.clientTelemetry.coverage, Evidence: report.clientTelemetry.reason },
					report.clientTelemetry.scope,
					"divider",
				),
			],
			hasHiddenDetails: false,
		};
	if (report.inventory)
		return { sections: inventorySections(report, expanded), expandedEvidence: "provided", completeness: "provided" };
	const summary = summarizeTlsAudit(report);
	const policy = listenerPolicyAnswer(report);
	const sections = policy
		? [fields({ Resource: report.configuration!.target, Result: policy }, "Listener policy")]
		: presentTlsSummary(report, summary, width, true);
	if (expanded) {
		const evidenceStart = sections.length;
		if (report.configurationRequests?.length) {
			sections.push({
				kind: "list",
				title: "Configuration requests",
				items: report.configurationRequests.map(
					({ path, status }) => `${path} · ${status ? `HTTP ${status}` : "No HTTP response"}`,
				),
			});
		}
		for (const live of report.reusedListenerEvidence?.observations ?? report.live) {
			const title = report.reusedListenerEvidence
				? "Reused listener observations"
				: live.scope === "Client to listener"
					? "Listener probes"
					: "Direct origin probes";
			sections.push(fields({ Endpoint: live.target, Coverage: live.coverage }, title));
			for (const address of live.addresses) {
				sections.push(
					fields({ SNI: address.sni ?? "IP literal · absent", OpenSSL: address.client }, address.address),
				);
				sections.push({
					kind: "table",
					layout: "frameless",
					title: "Handshake matrix (cipher samples)",
					columns: [
						{ key: "offer", label: "Offer" },
						{ key: "result", label: "Result" },
						{ key: "negotiated", label: "Protocol / key agreement / cipher" },
						{ key: "alpn", label: "ALPN" },
						{ key: "client", label: "Client certificate" },
					],
					rows: address.handshakes.map(row => ({
						offer: row.offer,
						result: `${row.status}${row.alert ? ` · alert ${row.alert}` : ""}`,
						negotiated: [row.protocol, row.group, row.cipher].filter(Boolean).join(" · ") || "—",
						alpn: row.alpn ?? "—",
						client:
							row.certificateRequested && row.clientCertificate === "anonymous accepted"
								? "requested · anonymous accepted"
								: row.clientCertificate,
					})),
					previewRows: address.handshakes.length,
				});
				const cert = address.certificate;
				if (cert) {
					sections.push(
						fields(
							{
								"Trust bundle": cert.trustBundle,
								OCSP: cert.ocsp,
								"Chain capture": cert.chainTruncated ? "Truncated" : "Complete",
								"Served chain order": cert.chainOrdered ? "Issuer order" : "Out of issuer order",
							},
							"Certificate validation",
						),
					);
					for (const [title, chain] of [
						["Served chain (wire order)", cert.served],
						["Trust path (leaf to anchor)", cert.verified],
					] as const)
						sections.push({
							kind: "list",
							title,
							items: chain.length
								? chain.map(
										entry =>
											`${entry.publicKey} · ${entry.signature} · ${entry.notBefore} to ${entry.notAfter} · SHA-256 ${entry.sha256}`,
									)
								: ["Unavailable"],
						});
				}
				if (address.headers?.httpsStatus)
					sections.push(fields({ "HTTPS response": String(address.headers.httpsStatus) }));
			}
		}
		const config = report.configuration;
		if (config) {
			if (policy && config.policyEvidence) {
				const { path, selection, definition, reference } = config.policyEvidence;
				sections.push(
					fields(
						{
							Field: path,
							Selection: selection,
							Source: reference,
							...(definition ? { Definition: definition } : {}),
						},
						"TLS policy source",
					),
				);
			}
			sections.push(
				fields(
					{
						Schema: config.schemaVersion,
					},
					"XC policy details",
				),
			);
			if (config.listener.length)
				sections.push({
					kind: "list",
					title: "Listener policy",
					items: config.listener.map(({ path, value }) => `${path} · ${value}`),
				});
			for (const pool of config.pools)
				sections.push({
					kind: "list",
					title: `Origin pool · ${pool.namespace}/${pool.name}`,
					items: [
						...pool.paths,
						...pool.evidence.map(({ path, value }) => `${path} · ${value}`),
						...(pool.gap ? [pool.gap] : []),
					],
				});
			if (config.gaps.length) sections.push({ kind: "list", title: "Configuration coverage", items: config.gaps });
			if (config.remediation) {
				sections.push({
					kind: "code",
					title: "High TLS profile preview",
					text: formatDiff(config.remediation.diff, "http_loadbalancer", config.target),
				});
				sections.push({ kind: "list", title: "Review workflow", items: [config.remediation.guidance] });
			}
		}
		if (report.references.length) sections.push({ kind: "list", title: "References", items: report.references });
		if (sections.length > evidenceStart)
			sections.splice(evidenceStart, 0, fields({}, "Technical evidence", "divider"));
	}
	return {
		summary: policy || summary.listener || summary.origin ? undefined : summary.headline,
		sections,
		showExpandHint: false,
		expandedEvidence: "provided",
		completeness: "provided",
	};
}

export const tlsAuditPresentation = {
	call(args: Record<string, unknown>): PluginView {
		const values: Record<string, string> = {};
		if (typeof args.inventory === "string") values["Inventory action"] = args.inventory;
		for (const [key, label] of [
			["endpoint", "Listener"],
			["originEndpoint", "Direct origin"],
		] as const) {
			const value = args[key];
			if (typeof value !== "string" || !value.trim()) continue;
			try {
				values[label] = parseAuditEndpoint(value.trim()).authority;
			} catch {
				values[label] = "Invalid HTTPS endpoint";
			}
		}
		if (resourceName(args.loadBalancer))
			values["Load balancer"] = resourceName(args.namespace)
				? `${args.namespace}/${args.loadBalancer}`
				: args.loadBalancer;
		if (args.verifyListener && !args.endpoint) values["Listener check"] = "Configured public HTTPS hostnames";
		return { sections: [fields(values)] };
	},
	result(result: AgentToolResult<TlsAuditReport>, options: { expanded: boolean; width?: number }): PluginView {
		if (
			result.details?.schemaVersion === 1 &&
			Array.isArray(result.details.live) &&
			Array.isArray(result.details.findings)
		)
			return tlsAuditView(result.details, options.expanded, options.width);
		return {
			hasHiddenDetails: false,
			sections: [
				{
					kind: "code",
					text: result.content.flatMap(item => (item.type === "text" ? [item.text] : [])).join("\n"),
				},
			],
		};
	},
};

export class TlsAuditTool implements AgentTool<typeof schema, TlsAuditReport> {
	readonly name = TLS_AUDIT_NAME;
	readonly label = TLS_AUDIT_TITLE;
	readonly description =
		"Audit XC TLS policy, PQC, trust and HTTPS within user scope. Clarify ambiguity. Distinguish direct and correlated origin evidence.";
	readonly parameters = schema;
	readonly presentation = tlsAuditPresentation;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_id: string,
		args: Static<typeof schema>,
		signal?: AbortSignal,
	): Promise<AgentToolResult<TlsAuditReport>> {
		const execution = captureXcshToolExecution(this.session.settings);
		const { environment } = execution;
		const question = this.session.getActiveHumanQuestion?.()?.trim();
		const manager = question ? this.session.getSessionManager?.() : undefined;
		const branch = manager?.getBranch() ?? [];
		const mode = question
			? (this.session.getActiveTlsEvidenceMode?.() ?? tlsEvidenceMode(question, branch, true))
			: "live";
		const configurationOnly = mode !== "live";
		if (question ? requestsTlsGroupTelemetry(question) : args.clientTelemetry) {
			const reason = "Visitor PQC usage remains unqualified. Verified visitor TLS-group observations collected · 0.";
			return {
				content: [{ type: "text", text: reason }],
				details: {
					schemaVersion: 1,
					evidenceMode: mode,
					clientTelemetry: { scope: "XC client traffic", coverage: "unavailable", reason },
					live: [],
					findings: [],
					references: ["https://docs.f5.com/distributed-cloud/reference/access-logs-ref/"],
				},
			};
		}
		const sessionId = manager?.getSessionId();
		const continuation = question ? namedTlsContinuation(question, branch) : undefined;
		const priorInventory = question && !continuation ? previousTlsInventory(branch, question) : undefined;
		const inventory = question ? inventoryTlsIntent(question, !!priorInventory, mode) : args.inventory;
		if (
			inventory &&
			question &&
			priorInventory?.changed &&
			!inventoryTlsIntent(question, false, mode) &&
			inventory !== "continue" &&
			inventory !== "remaining"
		)
			return this.#clarification(inventoryContextQuestion);
		if (inventory && !continuation)
			return this.#executeInventory(
				inventory,
				execution,
				priorInventory,
				mode,
				question ? inventoryKindRestriction(question) : undefined,
				signal,
			);
		const continuedConfiguration = continuation?.prior.configuration;
		const [continuedNamespace, continuedName] = continuedConfiguration?.target.split("/") ?? [];
		if (continuation) {
			const current = xcshRequestScope(execution, []);
			if (
				continuation.changed ||
				continuedNamespace !== environment.XCSH_NAMESPACE ||
				current.tenant !== continuation.prior.configurationScope?.tenant
			)
				return this.#clarification("Which load balancer should I verify in the current XC context?");
			const prior = continuation.prior;
			if (configurationOnly || continuation.intent === "remaining" || !prior.listenerBatch?.remaining.length)
				return this.#finish({
					schemaVersion: 1,
					evidenceMode: mode,
					live: [],
					findings: [],
					references: [],
					configuration: continuedConfiguration,
					configurationScope: prior.configurationScope,
					listenerBatch: { ...prior.listenerBatch!, targets: [] },
				});
			args = {};
		}
		const previousTarget = question ? priorTlsTarget(question, branch, mode) : {};
		const route = question
			? tlsRouteIntent(question, branch, mode)
			: args.routePath && validAuditRoutePath(args.routePath)
				? { path: args.routePath, verify: !!args.verifyUpstream }
				: undefined;
		const prepared = question
			? preparedTlsAuditArguments(question, branch, environment.XCSH_NAMESPACE, mode)
			: undefined;
		if (configurationOnly && prepared && typeof prepared.loadBalancer === "string") {
			args = {
				loadBalancer: prepared.loadBalancer,
				namespace: typeof prepared.namespace === "string" ? prepared.namespace : undefined,
			};
		}
		// Some providers fill omitted optional string arguments with an empty string.
		const correction = question && otherTlsAuthority(question, branch);
		const explicit = correction || (question && explicitTlsAuthority(question));
		const originValue = correction || configurationOnly ? undefined : args.originEndpoint?.trim();
		const endpointValue =
			explicit && (correction || explicit !== args.loadBalancer) && !originValue
				? `https://${explicit}`
				: args.endpoint?.trim() ||
					(!args.loadBalancer && previousTarget.endpoint && `https://${previousTarget.endpoint.authority}`);
		const requestedLoadBalancer = correction
			? undefined
			: continuedName ||
				args.loadBalancer?.trim() ||
				(!explicit && !endpointValue ? previousTarget.loadBalancer : undefined);
		const suppliedEndpoint = !configurationOnly && endpointValue ? parseAuditEndpoint(endpointValue) : undefined;
		if (originValue && !/^https:\/\//i.test(originValue)) throw new Error("Supply an explicit HTTPS origin URL.");
		const originFromListener =
			!configurationOnly &&
			!originValue &&
			suppliedEndpoint &&
			question &&
			identifiesDirectTlsOrigin(question, suppliedEndpoint)
				? suppliedEndpoint
				: undefined;
		const origin = originValue ? parseAuditEndpoint(originValue) : originFromListener;
		// An explicit origin takes precedence when the model also passes it as the listener.
		const endpoint =
			configurationOnly || (question && origin && origin.authority === suppliedEndpoint?.authority)
				? undefined
				: suppliedEndpoint;
		const selectedListener =
			question &&
			endpoint &&
			!origin &&
			requestedLoadBalancer &&
			resumesTlsListenerSelection(question, branch, endpoint, requestedLoadBalancer);
		const loadBalancer = selectedListener ? undefined : requestedLoadBalancer;
		const requestedNamespace = loadBalancer
			? continuedNamespace ||
				args.namespace?.trim() ||
				(loadBalancer === previousTarget.loadBalancer ? previousTarget.namespace : undefined)
			: undefined;
		const verifyListener =
			!configurationOnly &&
			!route?.verify &&
			!selectedListener &&
			!originFromListener &&
			(!!continuation || (prepared ? prepared.verifyListener === true : args.verifyListener));
		const remediation = question ? tlsRemediationBaseline(question, branch)?.listenerCapture : undefined;
		const checks = question ? requestedListenerChecks(question) : {};
		const verifyConfiguredAuthorities =
			!!loadBalancer &&
			!!question &&
			(barePqcBalancer(question) === loadBalancer ||
				!!remediation ||
				((checks.headers || checks.mtls) && !route && !/\b(?:origin|upstream|pool)\b/i.test(question)));
		const listenerPolicyOnly =
			mode === "configuration" &&
			!!loadBalancer &&
			!route &&
			!!question &&
			!checks.headers &&
			!checks.mtls &&
			(barePqcBalancer(question) === loadBalancer ||
				((/\btls ?1\.3\b/i.test(question) || hybridTlsQuestion.test(question)) &&
					!/\b(?:hsts|mtls|certificate|origin|upstream|pool|headers|redirect)\b/i.test(question)));
		const report: TlsAuditReport = {
			schemaVersion: 1,
			evidenceMode: mode,
			...(listenerPolicyOnly
				? { listenerPolicyQuestion: hybridTlsQuestion.test(question) ? "hybrid" : "tls13" }
				: {}),
			live: [],
			findings: [],
			references,
			checks:
				configurationOnly && !checks.headers && !checks.mtls
					? undefined
					: configurationOnly
						? checks
						: { headers: args.headers, mtls: args.mtls },
		};
		if (question && !continuation) {
			report.clarification = clarifyTlsAuditTarget(question, branch, {
				endpoint,
				origin,
				loadBalancer,
				namespace: requestedNamespace,
				activeNamespace: environment.XCSH_NAMESPACE,
				mode,
			});
			if (report.clarification)
				return {
					content: [{ type: "text", text: report.clarification }],
					details: { ...report, references: [] },
				};
		}
		if (!endpoint && !loadBalancer && !origin)
			throw new Error("Supply an HTTPS URL, DNS name, or an XC HTTP load balancer.");
		if (loadBalancer && !resourceName(loadBalancer)) throw new Error("Supply a valid XC load balancer name.");
		if (verifyListener && !loadBalancer) throw new Error("Listener verification requires a named XC load balancer.");
		if (!configurationOnly && args.headers && !endpoint && !origin && !verifyListener)
			throw new Error("The header check requires an HTTPS endpoint or configured listener verification.");
		const deadline = AbortSignal.timeout(35_000);
		const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const liveTasks = [
			...(endpoint && !route ? [auditEndpoint(endpoint, "Client to listener", !!args.headers, active, signal)] : []),
			...(origin && !configurationOnly
				? [auditEndpoint(origin, "Direct origin", !!args.headers, active, signal)]
				: []),
		];
		const configTask = async () => {
			if (!loadBalancer) return;
			const namespace = requestedNamespace ?? environment.XCSH_NAMESPACE;
			if (!resourceName(namespace) || !environment.XCSH_API_URL || !environment.XCSH_API_TOKEN) {
				return {
					scope: "XC configuration" as const,
					target: loadBalancer,
					coverage: "unavailable" as const,
					listener: [],
					pools: [],
					gaps: ["Activate an XC context with a valid namespace to read the load balancer."],
					schemaVersion: "unavailable",
				};
			}
			const configPath = `/api/config/namespaces/${namespace}/http_loadbalancers/${loadBalancer}`;
			report.configurationScope = xcshRequestScope(execution, [configPath]);
			const client = auditResourceClient(execution, namespace, active, report)!;
			return readAuditConfiguration(
				client,
				namespace,
				loadBalancer,
				active,
				route?.path,
				listenerPolicyOnly ? "policy" : verifyConfiguredAuthorities ? "listener" : "full",
			);
		};
		const [lives, configuration] = await Promise.all([Promise.all(liveTasks), configTask()]);
		report.configuration = configuration;
		if (verifyListener && !endpoint) {
			if (configuration?.probeEndpoints?.length) {
				const configurationKey = listenerConfigurationKey(configuration);
				const binding = sessionId ? bindListenerEvidence(report, execution, configurationKey) : undefined;
				if (
					remediation &&
					(remediation.sessionId !== sessionId || !sameRemediationListener(remediation.binding, binding))
				) {
					configuration.gaps.push(
						"Remediation verification requires the original scoped listener and HTTPS authorities.",
					);
					return this.#finish({ ...report, remediationVerification: "inconclusive" });
				}
				const priorBatch = continuation?.prior.listenerBatch;
				if (priorBatch && priorBatch.configurationKey !== configurationKey)
					return this.#finish({
						...report,
						configuration,
						clarification: "The listener configuration changed. Should I audit the current load balancer again?",
					});
				const pending = priorBatch?.remaining ?? configuration.probeEndpoints;
				report.listenerBatch = {
					targets: verifyConfiguredAuthorities ? pending : pending.slice(0, maxTlsAuditTargets),
					remaining: verifyConfiguredAuthorities ? [] : pending.slice(maxTlsAuditTargets),
					configurationKey,
				};
				const path = priorBatch?.path ?? (question ? routePathFromQuestion(question) : args.routePath);
				if (path && validAuditRoutePath(path)) report.listenerBatch.path = path;
				lives.unshift(
					...(await probeNamedListeners(
						report.listenerBatch.targets,
						args.headers === true,
						signal,
						report.listenerBatch.path,
					)),
				);
				if (sessionId && binding)
					report.listenerCapture = { sessionId, capturedAt: new Date().toISOString(), binding };
				if (
					!verifyConfiguredAuthorities &&
					lives.length > 0 &&
					lives.every(live => live.addresses.length === 0) &&
					lives.some(live => live.gaps.some(gap => gap.includes("non-public DNS")))
				)
					report.clarification = tlsListenerSelectionQuestion;
			} else if (
				!verifyConfiguredAuthorities &&
				configuration &&
				configuration.coverage !== "unavailable" &&
				!configuration.listener.some(row => row.path === "spec.http" && row.value === "Configured")
			) {
				report.clarification = tlsListenerSelectionQuestion;
			}
		}
		report.live = lives;
		if (
			mode !== "configuration" &&
			(!remediation || mode === "live") &&
			configuration &&
			question &&
			(remediation || hybridTlsQuestion.test(question) || /\bcomplian(?:ce|t)\b/i.test(question))
		) {
			report.readiness = qualifyTlsReadiness(report);
			if (sessionId && mode === "recorded") {
				const binding = bindListenerEvidence(report, execution, listenerConfigurationKey(configuration));
				const reused = binding && reuseListenerEvidence(branch, question, sessionId, binding);
				if (reused) {
					const readiness = qualifyTlsReadiness(report, reused.observations);
					if (readiness.verdict !== "unqualified") {
						report.reusedListenerEvidence = reused;
						report.readiness = readiness;
					}
				}
			}
		}
		if (remediation) {
			const freshRevision = report.listenerCapture?.binding.loadBalancer.version;
			report.remediationVerification =
				report.readiness?.verdict === "no" && mode === "live"
					? "still failing"
					: report.readiness?.verdict === "yes" &&
							freshRevision &&
							freshRevision !== remediation.binding.loadBalancer.version
						? "verified"
						: "inconclusive";
		}
		report.findings.push(...lives.flatMap(live => classifyLive(live, !!args.headers)));
		if (configuration && !listenerPolicyOnly && !verifyConfiguredAuthorities) {
			report.upstreamTelemetry =
				!configurationOnly && route?.verify
					? await auditUpstreamConnection(
							configuration,
							endpoint,
							environment.XCSH_TLS_ORIGIN_LOG ?? process.env.XCSH_TLS_ORIGIN_LOG,
							signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000),
							signal,
						)
					: {
							scope: "XC to origin",
							coverage: "unverified",
							reason:
								"Correlate an XC request with origin-side TLS and client-identity telemetry to verify the actual upstream connection.",
						};
			if (configuration.remediation)
				report.findings.push({
					id: configuration.remediation.reason === "tls13-cap" ? "XC_TLS_VERSION_CAP" : "XC_TLS_OBSOLETE_PROFILE",
					severity: "high",
					scope: "XC configuration",
					evidence:
						configuration.remediation.reason === "tls13-cap"
							? `${configuration.remediation.path} caps TLS below version 1.3.`
							: `${configuration.remediation.path} selects an obsolete TLS profile.`,
					guidance: "Review the expanded High TLS profile preview.",
				});
			for (const pool of configuration.pools) {
				const target = `${pool.namespace}/${pool.name}`;
				if (pool.evidence.some(entry => entry.path === "spec.no_tls"))
					report.findings.push({
						id: "XC_ORIGIN_PLAINTEXT",
						severity: "high",
						scope: "XC configuration",
						evidence: `${target} selects no origin TLS.`,
						guidance: "Enable origin TLS and configure SNI and a trusted origin certificate.",
					});
				if (pool.evidence.some(entry => entry.path === "spec.use_tls.skip_server_verification"))
					report.findings.push({
						id: "XC_ORIGIN_UNVERIFIED",
						severity: "high",
						scope: "XC configuration",
						evidence: `${target} skips origin certificate verification.`,
						guidance: "Select a trusted CA source and verify the intended origin identity and SNI.",
					});
			}
		}
		if (origin && !configuration)
			report.upstreamTelemetry = {
				scope: "XC to origin",
				coverage: "unverified",
				reason:
					"A direct origin probe measures this client's connection. Upstream behavior requires correlated XC request telemetry.",
			};
		report.findings.sort((left, right) => severityRank[left.severity] - severityRank[right.severity]);
		const text = auditSummaryText(report);
		return {
			content: [
				{
					type: "text",
					text: [
						text,
						report.clarification &&
							`Ask the user this question before any further probe: ${report.clarification}`,
						this.session.hasUI &&
							!report.clarification &&
							"The full result is already visible in the terminal. Add only requested interpretation or one priority the evidence supports. If no additional answer is needed, end the turn without repeating the report.",
					]
						.filter(Boolean)
						.join("\n\n"),
				},
			],
			details: report,
		};
	}

	#finish(report: TlsAuditReport): AgentToolResult<TlsAuditReport> {
		return {
			content: [
				{ type: "text", text: [auditSummaryText(report), report.clarification].filter(Boolean).join("\n\n") },
			],
			details: report,
		};
	}

	#clarification(question: string): AgentToolResult<TlsAuditReport> {
		return {
			content: [{ type: "text", text: question }],
			details: { schemaVersion: 1, live: [], findings: [], references: [], clarification: question },
		};
	}

	async #executeInventory(
		intent: InventoryIntent,
		execution: ReturnType<typeof captureXcshToolExecution>,
		prior: ReturnType<typeof previousTlsInventory>,
		mode: TlsAuditReport["evidenceMode"],
		kind: InventoryKind | undefined,
		signal?: AbortSignal,
	): Promise<AgentToolResult<TlsAuditReport>> {
		const allowProbes = mode === "live";
		const namespace = execution.environment.XCSH_NAMESPACE;
		const report: TlsAuditReport = { schemaVersion: 1, evidenceMode: mode, live: [], findings: [], references };
		const finish = (): AgentToolResult<TlsAuditReport> => ({
			content: [
				{ type: "text", text: [auditSummaryText(report), report.clarification].filter(Boolean).join("\n\n") },
			],
			details: report,
		});
		if (!resourceName(namespace)) {
			report.inventory = unavailableInventory("unavailable", "Activate an XC context with a valid namespace.");
			return finish();
		}
		report.configurationScope = xcshRequestScope(
			execution,
			inventoryKinds.map(kind => `/api/config/namespaces/${namespace}/${kind}s`),
		);
		if (
			(intent === "continue" || intent === "remaining") &&
			prior &&
			(prior.changed ||
				!prior.scope?.namespaces.includes(namespace) ||
				prior.scope.tenant !== report.configurationScope.tenant)
		)
			return this.#clarification(inventoryContextQuestion);
		if (intent === "remaining" || (intent === "continue" && (!allowProbes || !prior?.batch?.remaining.length))) {
			report.inventory = prior?.inventory ?? unavailableInventory(namespace, "No previous live verification batch.");
			report.inventoryBatch = prior?.batch && { ...prior.batch, targets: [] };
			return finish();
		}
		const cancel = signal ?? new AbortController().signal;
		const active = AbortSignal.any([cancel, AbortSignal.timeout(35_000)]);
		const client = auditResourceClient(execution, namespace, active, report);
		const tenant = report.configurationScope.tenant;
		report.inventory = client
			? await auditInventory(client, namespace, active, signal, tenant)
			: unavailableInventory(namespace, "Activate an authenticated XC context to read the load balancer inventory.");
		if (allowProbes && intent !== "list" && intent !== "assess" && client) {
			const api = new URL(execution.environment.XCSH_API_URL!);
			const scope = createHash("sha256")
				.update(
					JSON.stringify([
						api.origin,
						api.pathname,
						tenant,
						namespace,
						execution.delegatedTenant?.tenantId,
						execution.environment.XCSH_CONTEXT_NAME,
					]),
				)
				.digest("hex");
			const publicOnly = intent === "continue" ? prior!.batch!.publicOnly : intent === "verify-public";
			report.inventoryBatch = planInventoryProbes(
				report.inventory,
				publicOnly,
				intent === "continue" ? prior?.batch : undefined,
				scope,
				intent === "continue" ? prior?.batch?.kind : kind,
			);
			report.live = await probeInventoryBatch(
				report.inventoryBatch,
				AbortSignal.any([cancel, AbortSignal.timeout(120_000)]),
				{ apiOrigin: api.origin, tenant: tenant ?? "", namespace },
				cancel,
			);
		}
		return finish();
	}
}
