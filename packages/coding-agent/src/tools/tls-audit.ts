import type { AgentTool, AgentToolResult, PluginView } from "@f5-sales-demo/pi-agent-core";
import { formatDiff, ResourceClient } from "@f5-sales-demo/pi-resource-management";
import { SingleAttemptTransport } from "@f5-sales-demo/xcsh-f5-core";
import { type Static, Type } from "@sinclair/typebox";
import { captureXcshToolExecution } from "../services/context-execution";
import {
	auditEndpoint,
	classifyLive,
	parseAuditEndpoint,
	readAuditConfiguration,
	resourceName,
	type TlsAuditReport,
	type TlsFinding,
} from "../services/tls-audit";
import { summarizeTlsAudit } from "../services/tls-audit-summary";
import {
	clarifyTlsAuditTarget,
	resumesTlsListenerSelection,
	tlsListenerSelectionQuestion,
} from "../services/tls-audit-target";
import { assertDelegatedRequest } from "../services/xcsh-delegated-access";
import { formatXcshRequestScope, xcshDisplayPath, xcshRequestScope } from "../services/xcsh-request-scope";
import type { ToolSession } from "./index";

export const TLS_AUDIT_NAME = "tls_audit";
export const TLS_AUDIT_TITLE = "TLS and PQC audit";
const schema = Type.Object(
	{
		endpoint: Type.Optional(
			Type.String({
				maxLength: 2048,
				description: "Selected HTTPS listener URL or DNS name. Probes use its host and port.",
			}),
		),
		loadBalancer: Type.Optional(
			Type.String({ maxLength: 253, description: "XC HTTP load balancer name in the active context." }),
		),
		namespace: Type.Optional(
			Type.String({ maxLength: 253, description: "XC namespace. Defaults to the active context namespace." }),
		),
		verifyListener: Type.Optional(
			Type.Boolean({
				description:
					"Verify the sole configured HTTPS hostname only for a requested live client-to-listener check. Omit if an explicit endpoint is supplied.",
			}),
		),
		mtls: Type.Optional(
			Type.Boolean({
				description:
					"Highlight anonymous-client acceptance or rejection for a question about client certificates or mTLS.",
			}),
		),
		originEndpoint: Type.Optional(
			Type.String({ maxLength: 2048, description: "Explicit HTTPS origin URL for a separate direct probe." }),
		),
		headers: Type.Optional(
			Type.Boolean({
				description:
					"Set only for requested HSTS or plain HTTP redirect checks. Uses HEAD / on authenticated HTTPS and, for port 443, port 80 on the same address.",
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

function fields(values: Record<string, string>, title?: string): Section {
	return { kind: "fields", title, values, previewFields: "all", layout: "plain" };
}

function findingsForPreview(findings: TlsFinding[]): TlsFinding[] {
	const unique = new Map<string, TlsFinding>();
	for (const finding of findings) {
		const key = `${finding.scope}/${finding.id}`;
		if (!unique.has(key)) unique.set(key, finding);
	}
	return [...unique.values()].slice(0, 3);
}

function findingText(finding: TlsFinding): string {
	return `${finding.severity.toUpperCase()} · ${finding.scope} · ${finding.evidence} ${finding.guidance}`;
}

export function tlsAuditView(report: TlsAuditReport, expanded: boolean): PluginView {
	const { headline, rows } = summarizeTlsAudit(report, expanded);
	const sections: Section[] = rows.map(row => fields(row));
	if (report.configurationScope) {
		const status = report.configurationRequests?.[0]?.status;
		sections.unshift(
			fields({
				Scope: formatXcshRequestScope(report.configurationScope),
				"Load balancer read": status ? `HTTP ${status}` : "No HTTP response",
			}),
		);
	}
	if (expanded && report.configurationRequests?.length)
		sections.push({
			kind: "list",
			title: "Configuration requests",
			items: report.configurationRequests.map(
				({ path, status }) => `${path} · ${status ? `HTTP ${status}` : "No HTTP response"}`,
			),
		});
	if (report.findings.length) {
		sections.push({
			kind: "list",
			title: "Findings",
			items: (expanded ? report.findings : findingsForPreview(report.findings)).map(findingText),
		});
	}
	if (expanded) {
		for (const live of report.live) {
			sections.push(
				fields(
					{ Coverage: live.coverage, Addresses: `${live.addresses.length} probed / ${live.resolved} resolved` },
					live.scope,
				),
			);
			if (live.gaps.length) sections.push({ kind: "list", title: "Probe coverage", items: live.gaps });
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
								"Path to trust anchor": cert.trusted ? "Verified" : "Unverified",
								"Service identity": cert.hostnameMatches ? "Matches" : "Mismatch",
								"Served chain validity": cert.timeValid ? "Current" : "Not current",
								"TLS server purpose": cert.serverPurpose ? "Valid" : "Invalid",
								"Overall validation": cert.validation,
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
				if (address.headers)
					sections.push(
						fields(
							{
								Status: address.headers.httpsStatus
									? String(address.headers.httpsStatus)
									: address.headers.status,
								HSTS:
									address.headers.status === "observed"
										? address.headers.hsts
											? "Active"
											: "Absent or inactive"
										: "Unverified",
								"HTTP redirect": address.headers.redirect,
							},
							"HTTPS headers",
						),
					);
			}
		}
		const config = report.configuration;
		if (config) {
			sections.push(
				fields(
					{
						Resource: config.target,
						Schema: config.schemaVersion,
						...(config.configurationDomains?.length ? { Domains: config.configurationDomains.join(", ") } : {}),
					},
					config.scope,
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
		if (report.upstreamTelemetry)
			sections.push({ kind: "list", title: "XC to origin", items: [report.upstreamTelemetry.reason] });
		sections.push({ kind: "list", title: "References", items: report.references });
	}
	return {
		summary: headline,
		sections,
		hasHiddenDetails: !expanded && !!(report.live.length || report.configuration || report.references.length),
		expandedEvidence: "provided",
		completeness: "provided",
	};
}

export const tlsAuditPresentation = {
	call(args: Record<string, unknown>): PluginView {
		const values: Record<string, string> = {};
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
		if (args.verifyListener && !args.endpoint) values["Listener check"] = "Use a single configured HTTPS hostname";
		return { sections: [fields(values)] };
	},
	result(result: AgentToolResult<TlsAuditReport>, options: { expanded: boolean }): PluginView {
		if (
			result.details?.schemaVersion === 1 &&
			Array.isArray(result.details.live) &&
			Array.isArray(result.details.findings)
		)
			return tlsAuditView(result.details, options.expanded);
		return {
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
		"Read-only TLS, PQC (post-quantum key agreement / ML-KEM), certificate trust, HSTS, and mTLS audit. Use when the user asks about observed HTTPS behavior or named XC HTTP load balancer TLS configuration. A statement naming or comparing resources only establishes context. Use an explicit HTTPS URL or DNS name from the current user turn before conversational references. Reuse one user-established target on the active branch for a clear follow-up. Ask one focused question if the target is missing, multiple targets are possible, or the XC context changed and a prior load balancer reference is ambiguous. Set verifyListener for live client-facing PQC questions about a named XC load balancer, including when its policy is known. For XC-to-origin questions, use configuration and an explicit origin URL if supplied. If asked to choose a hostname, relay the question and wait for the selected endpoint. Answer from the measured evidence and keep live listener, configuration, direct origin and actual XC-to-origin behavior distinct.";
	readonly parameters = schema;
	readonly presentation = tlsAuditPresentation;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_id: string,
		args: Static<typeof schema>,
		signal?: AbortSignal,
	): Promise<AgentToolResult<TlsAuditReport>> {
		const execution = captureXcshToolExecution(this.session.settings);
		const { environment, delegatedTenant } = execution;
		// Some providers fill omitted optional string arguments with an empty string.
		const endpointValue = args.endpoint?.trim();
		const originValue = args.originEndpoint?.trim();
		const requestedLoadBalancer = args.loadBalancer?.trim() || undefined;
		const suppliedEndpoint = endpointValue ? parseAuditEndpoint(endpointValue) : undefined;
		if (originValue && !/^https:\/\//i.test(originValue)) throw new Error("Supply an explicit HTTPS origin URL.");
		const origin = originValue ? parseAuditEndpoint(originValue) : undefined;
		const question = this.session.getActiveHumanQuestion?.()?.trim();
		const branch = question ? (this.session.getSessionManager?.().getBranch() ?? []) : [];
		// An explicit origin takes precedence when the model also passes it as the listener.
		const endpoint =
			question && origin && origin.authority === suppliedEndpoint?.authority ? undefined : suppliedEndpoint;
		const selectedListener =
			question &&
			endpoint &&
			!origin &&
			requestedLoadBalancer &&
			resumesTlsListenerSelection(question, branch, endpoint, requestedLoadBalancer);
		const loadBalancer = selectedListener ? undefined : requestedLoadBalancer;
		const requestedNamespace = loadBalancer ? args.namespace?.trim() || undefined : undefined;
		const verifyListener = !selectedListener && args.verifyListener;
		const report: TlsAuditReport = {
			schemaVersion: 1,
			live: [],
			findings: [],
			references,
			checks: { headers: args.headers, mtls: args.mtls },
		};
		if (question) {
			report.clarification = clarifyTlsAuditTarget(question, branch, {
				endpoint,
				origin,
				loadBalancer,
				namespace: requestedNamespace,
				activeNamespace: environment.XCSH_NAMESPACE,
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
		if (args.headers && !endpoint && !origin && !verifyListener)
			throw new Error("The header check requires an HTTPS endpoint or configured listener verification.");
		const deadline = AbortSignal.timeout(35_000);
		const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const liveTasks = [
			...(endpoint ? [auditEndpoint(endpoint, "Client to listener", !!args.headers, active, signal)] : []),
			...(origin ? [auditEndpoint(origin, "Direct origin", !!args.headers, active, signal)] : []),
		];
		const configTask = async () => {
			if (!loadBalancer) return;
			const namespace = requestedNamespace ?? environment.XCSH_NAMESPACE;
			const { XCSH_API_URL: apiUrl, XCSH_API_TOKEN: apiToken } = environment;
			if (!apiUrl || !apiToken || !resourceName(namespace)) {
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
			const requests: NonNullable<TlsAuditReport["configurationRequests"]> = [];
			report.configurationRequests = requests;
			const transport = new SingleAttemptTransport(
				apiToken,
				active,
				delegatedTenant ? url => assertDelegatedRequest(apiUrl, url) : undefined,
			);
			const client = new ResourceClient({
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
			return readAuditConfiguration(client, namespace, loadBalancer, active);
		};
		const [lives, configuration] = await Promise.all([Promise.all(liveTasks), configTask()]);
		if (verifyListener && !endpoint) {
			if (configuration?.configuredEndpoint) {
				lives.unshift(
					await auditEndpoint(
						parseAuditEndpoint(configuration.configuredEndpoint),
						"Client to listener",
						!!args.headers,
						active,
						signal,
					),
				);
			} else {
				report.clarification = tlsListenerSelectionQuestion;
			}
		}
		report.live = lives;
		report.configuration = configuration;
		report.findings.push(...lives.flatMap(live => classifyLive(live, !!args.headers)));
		if (configuration) {
			report.upstreamTelemetry = {
				scope: "XC to origin",
				coverage: "unverified",
				reason:
					"Correlate an XC request with origin-side TLS and client-identity telemetry to verify the actual upstream connection.",
			};
			if (configuration.remediation)
				report.findings.push({
					id: "XC_TLS_OBSOLETE_PROFILE",
					severity: "high",
					scope: "XC configuration",
					evidence: `${configuration.remediation.path} selects an obsolete TLS profile.`,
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
		const { headline, rows } = summarizeTlsAudit(report, true);
		const configurationStatus = report.configurationRequests?.[0]?.status;
		return {
			content: [
				{
					type: "text",
					text: [
						headline,
						...(report.configurationScope
							? [
									formatXcshRequestScope(report.configurationScope),
									configurationStatus
										? `Load balancer read · HTTP ${configurationStatus}`
										: "Load balancer read · No HTTP response",
								]
							: []),
						...rows.flatMap(values => Object.entries(values).map(([label, status]) => `${label} · ${status}`)),
						...report.findings.slice(0, 10).map(findingText),
						...(configuration?.gaps ?? []),
					].join("\n"),
				},
			],
			details: report,
		};
	}
}
