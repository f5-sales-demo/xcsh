import type { AgentTool, AgentToolResult, PluginView } from "@f5-sales-demo/pi-agent-core";
import { formatDiff, ResourceClient } from "@f5-sales-demo/pi-resource-management";
import { SingleAttemptTransport } from "@f5-sales-demo/xcsh-f5-core";
import { type Static, Type } from "@sinclair/typebox";
import { captureContextExecution } from "../services/context-execution";
import {
	auditEndpoint,
	classifyLive,
	parseAuditEndpoint,
	readAuditConfiguration,
	resourceName,
	type TlsAuditReport,
	type TlsFinding,
} from "../services/tls-audit";
import { assertDelegatedRequest } from "../services/xcsh-delegated-access";
import type { ToolSession } from "./index";

export const TLS_AUDIT_NAME = "tls_audit";
export const TLS_AUDIT_TITLE = "TLS and PQC audit";
const schema = Type.Object(
	{
		endpoint: Type.Optional(
			Type.String({ maxLength: 2048, description: "Explicit HTTPS listener URL. Probes use its host and port." }),
		),
		loadBalancer: Type.Optional(
			Type.String({ maxLength: 253, description: "XC HTTP load balancer name in the active context." }),
		),
		namespace: Type.Optional(
			Type.String({ maxLength: 253, description: "XC namespace. Defaults to the active context namespace." }),
		),
		originEndpoint: Type.Optional(
			Type.String({ maxLength: 2048, description: "Explicit HTTPS origin URL for a separate direct probe." }),
		),
		headers: Type.Optional(
			Type.Boolean({
				description:
					"Check HSTS using HEAD / on authenticated HTTPS. For port 443 also check the HTTP port 80 redirect on the same pinned address.",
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

function summary(report: TlsAuditReport): Record<string, string> {
	const rows = report.live.map(item => {
		const observed = new Set(
			item.addresses.flatMap(address => {
				const modern = address.handshakes.find(row => row.offer === "Modern" && row.status === "negotiated");
				return modern
					? [
							[modern.protocol, modern.group, address.certificate?.served[0]?.publicKey]
								.filter(Boolean)
								.join(" · "),
						]
					: [];
			}),
		);
		return [item.scope, [item.target, item.coverage, ...observed].join(" · ")];
	});
	if (report.configuration)
		rows.push(["XC configuration", `${report.configuration.target} · ${report.configuration.coverage}`]);
	if (report.upstreamTelemetry) rows.push(["XC to origin", report.upstreamTelemetry.coverage]);
	const coverages = [
		...report.live.map(item => item.coverage),
		...(report.configuration ? [report.configuration.coverage] : []),
		...(report.upstreamTelemetry ? [report.upstreamTelemetry.coverage] : []),
	];
	const coverage = coverages.every(value => value === "observed")
		? "observed"
		: coverages.every(value => value === "unavailable" || value === "unverified")
			? "unavailable"
			: "partial";
	return Object.fromEntries([["Coverage", coverage], ...rows]);
}

function findingText(finding: TlsFinding): string {
	return `${finding.severity.toUpperCase()} · ${finding.scope} · ${finding.evidence} ${finding.guidance}`;
}

export function tlsAuditView(report: TlsAuditReport, expanded: boolean): PluginView {
	const sections: Section[] = [fields(summary(report))];
	if (report.findings.length) {
		sections.push({
			kind: "list",
			title: "Findings",
			items: (expanded ? report.findings : report.findings.slice(0, 4)).map(findingText),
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
			sections.push(fields({ Resource: config.target, Schema: config.schemaVersion }, config.scope));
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
	return { sections, hasHiddenDetails: !expanded, expandedEvidence: "provided", completeness: "provided" };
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
		"Audit TLS, certificate trust, mTLS and post-quantum TLS key agreement for an explicitly selected HTTPS listener and/or XC HTTP load balancer. Compare configured origin policies and optionally an explicitly selected origin. Read-only.";
	readonly parameters = schema;
	readonly presentation = tlsAuditPresentation;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_id: string,
		args: Static<typeof schema>,
		signal?: AbortSignal,
	): Promise<AgentToolResult<TlsAuditReport>> {
		const { environment, delegatedTenant } = captureContextExecution(this.session.settings);
		// Some providers fill omitted optional string arguments with an empty string.
		const endpointValue = args.endpoint?.trim();
		const originValue = args.originEndpoint?.trim();
		const loadBalancer = args.loadBalancer?.trim() || undefined;
		const requestedNamespace = args.namespace?.trim() || undefined;
		const endpoint = endpointValue ? parseAuditEndpoint(endpointValue) : undefined;
		const origin = originValue ? parseAuditEndpoint(originValue) : undefined;
		if (!endpoint && !loadBalancer && !origin)
			throw new Error("Supply an explicit HTTPS endpoint or an XC HTTP load balancer.");
		if ((requestedNamespace && !loadBalancer) || (loadBalancer && !resourceName(loadBalancer)))
			throw new Error("Supply a valid XC load balancer name when using a namespace.");
		if (args.headers && !endpoint && !origin)
			throw new Error("The header check requires an explicit HTTPS endpoint.");
		const deadline = AbortSignal.timeout(35_000);
		const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const report: TlsAuditReport = { schemaVersion: 1, live: [], findings: [], references };
		const liveTasks = [
			...(endpoint ? [auditEndpoint(endpoint, "Client to listener", !!args.headers, active)] : []),
			...(origin ? [auditEndpoint(origin, "Direct origin", !!args.headers, active)] : []),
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
			const client = new ResourceClient({
				apiUrl,
				apiToken,
				namespace,
				transport: new SingleAttemptTransport(
					apiToken,
					active,
					delegatedTenant ? url => assertDelegatedRequest(apiUrl, url) : undefined,
				),
			});
			return readAuditConfiguration(client, namespace, loadBalancer, active);
		};
		const [lives, configuration] = await Promise.all([Promise.all(liveTasks), configTask()]);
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
		const notes = [...report.live.flatMap(item => item.gaps), ...(configuration?.gaps ?? [])];
		return {
			content: [
				{
					type: "text",
					text: [
						...Object.entries(summary(report)).map(([scope, status]) => `${scope} · ${status}`),
						...report.findings.slice(0, 10).map(findingText),
						...notes,
					].join("\n"),
				},
			],
			details: report,
		};
	}
}
