import type { PluginSection } from "@f5-sales-demo/pi-agent-core";
import { isHybridTlsGroup, type TlsAuditReport } from "../services/tls-audit";
import { type InventoryAudit, inventoryResourceVerdict } from "../services/tls-audit-inventory";
import { formatXcshRequestScope } from "../services/xcsh-request-scope";

type Authority = ReturnType<typeof inventoryResourceVerdict>["authorities"][number];
type Table = Extract<PluginSection, { kind: "table" }>;
type Row = Record<string, string>;

const verdictLabel = { yes: "Yes", no: "No", unverified: "Unverified" };
const authorityFields = [
	"Authority",
	"Evidence",
	"PQC readiness",
	"TLS version",
	"Key agreement",
	"Certificate",
	"HTTPS response",
];

function table(title: string, rows: Row[], columns: string[]): Table {
	const first = columns[0]!;
	return {
		kind: "table",
		title,
		titleStyle: "divider",
		layout: "frameless",
		columns: columns.map(key =>
			key === first
				? { key, minWidth: rows.reduce((width, row) => Math.max(width, row[key]?.length ?? 0), key.length) }
				: { key, minWidth: key.length },
		),
		rows,
		previewRows: rows.length,
	};
}

function authorityStatus(authority: Authority) {
	const addresses = authority.observation?.addresses ?? [];
	const handshakes = addresses.flatMap(address => address.handshakes);
	const negotiated = handshakes.filter(row => row.status === "negotiated");
	const unique = (values: (string | undefined)[]) => [...new Set(values.filter(Boolean))].join(", ");
	const statuses = [
		...new Set(
			[
				...handshakes.map(row => row.httpsStatus),
				...addresses.map(row => row.request?.httpsStatus ?? row.headers?.httpsStatus),
			].filter((status): status is number => status !== undefined),
		),
	].sort((a, b) => a - b);
	return {
		attention: authority.verdict !== "yes" || statuses.some(status => status >= 400),
		fields: {
			Authority: authority.label,
			Evidence: authority.state,
			"PQC readiness": verdictLabel[authority.verdict],
			"TLS version":
				unique(negotiated.map(row => row.protocol?.replace(/^TLSv/, "TLS "))) ||
				(handshakes.some(row => row.offer === "TLS 1.3" && row.status === "rejected" && row.alert === 70)
					? "TLS 1.3 rejected"
					: "Unobserved"),
			"Key agreement":
				unique(negotiated.map(row => (isHybridTlsGroup(row.group) ? `${row.group} (hybrid)` : row.group))) ||
				"Unobserved",
			Certificate:
				unique([
					...handshakes.map(row => row.certificateValidation),
					...addresses.map(row => row.certificate?.validation),
				]) || "Unobserved",
			"HTTPS response":
				authority.protocol === "tcp" ? "N/A" : statuses.map(status => `HTTP ${status}`).join(", ") || "Unobserved",
		},
	};
}

function inventoryRows(inventory: InventoryAudit, report: TlsAuditReport) {
	return inventory.entries.map(entry => ({
		entry,
		...inventoryResourceVerdict(entry, report.live, report.inventoryBatch),
	}));
}

function inventorySections(
	inventory: InventoryAudit,
	report: TlsAuditReport,
	rows: ReturnType<typeof inventoryRows>,
	full: boolean,
): PluginSection[] {
	const authorities = rows.flatMap(row => row.authorities);
	const coverage = (state: Authority["state"]) => authorities.filter(authority => authority.state === state).length;
	const sections: PluginSection[] = [
		{
			kind: "fields",
			title: "Load balancer hybrid TLS readiness",
			titleStyle: "divider",
			layout: "plain",
			previewFields: "all",
			values: {
				Scope: report.configurationScope
					? formatXcshRequestScope(report.configurationScope)
					: `Namespace ${inventory.namespace}`,
				"Configuration coverage": inventory.coverage,
				"Load balancers": String(rows.length),
				"Authority coverage": authorities.length
					? `${coverage("Observed")} observed · ${coverage("Unresolved")} unresolved · ${coverage("Pending")} pending · ${coverage("Not checked")} not checked`
					: "No concrete TLS authority listed",
			},
		},
	];
	if (rows.length) {
		const columns = ["Load balancer", "TLS policy", "PQC readiness"];
		if (full) columns.push("Listener", "Notes");
		sections.push(
			table(
				"PQC readiness by load balancer",
				rows.map(({ entry, verdict, reasons }) => ({
					"Load balancer": entry.name,
					"TLS policy":
						entry.listener === "http"
							? "No TLS listener"
							: `${entry.policy ?? "Unresolved"} · TLS 1.3 ${entry.tls13}`,
					"PQC readiness": entry.listener === "http" ? "N/A" : verdictLabel[verdict],
					Listener: entry.listener === "https_auto_cert" ? "HTTPS (auto cert)" : entry.listener.toUpperCase(),
					Notes: reasons.join(" · ") || "None",
				})),
				columns,
			),
		);
		const findings = rows.flatMap(({ entry, reasons }) => reasons.map(reason => `${entry.name} · ${reason}`));
		if (!full && findings.length)
			sections.push({ kind: "list", title: "Listener configuration gaps", items: findings });
	}
	const attention: Row[] = [];
	for (const { entry, authorities } of rows) {
		const status = authorities.map(authority => ({ ...authorityStatus(authority), authority }));
		if (full && status.length) {
			const kind = entry.kind === "tcp_loadbalancer" ? "TCP" : "HTTP";
			sections.push(
				table(
					`${entry.name} (${kind}) · Authorities`,
					status.map(row => row.fields),
					authorityFields,
				),
			);
		} else {
			for (const { attention: needsAttention, fields, authority } of status) {
				if (needsAttention && authority.state !== "Not checked")
					attention.push({
						Authority: fields.Authority,
						"Load balancer": entry.name,
						"PQC readiness": fields["PQC readiness"],
						Evidence: [
							authority.state,
							fields["HTTPS response"] !== "Unobserved" && fields["HTTPS response"] !== "N/A"
								? `${fields["HTTPS response"]} (application response)`
								: undefined,
							...(authority.verdict === "yes" ? [] : authority.reasons),
						]
							.filter(Boolean)
							.join(" · "),
					});
			}
		}
	}
	if (attention.length)
		sections.push(
			table("Authorities needing attention", attention, ["Authority", "Load balancer", "PQC readiness", "Evidence"]),
		);
	const gaps = [...inventory.gaps, ...(report.inventoryBatch?.gaps ?? [])];
	if (gaps.length) sections.push({ kind: "list", title: "Coverage gaps", items: gaps });
	return sections;
}

export function tlsInventorySections(
	inventory: InventoryAudit,
	report: TlsAuditReport,
	expanded: boolean,
): PluginSection[] {
	const rows = inventoryRows(inventory, report);
	const sections = inventorySections(inventory, report, rows, expanded);
	if (!expanded) return sections;
	if (report.configurationRequests?.length)
		sections.push({
			kind: "list",
			title: "Configuration requests",
			titleStyle: "divider",
			items: report.configurationRequests.map(
				({ path, status }) => `${path} · ${status ? `HTTP ${status}` : "No HTTP response"}`,
			),
		});
	for (const { entry, authorities } of rows) {
		if (entry.fields?.length)
			sections.push({
				kind: "list",
				title: `${entry.name} · configuration fields`,
				items: entry.fields.map(({ path, value }) => `${path} · ${value}`),
			});
		for (const authority of authorities) {
			const { observation } = authority;
			if (!observation && authority.state === "Not checked") continue;
			const requests =
				observation?.addresses.flatMap(address =>
					[address.request ?? address.headers].flatMap(response =>
						response
							? [
									`${address.address} · HTTPS request · ${response.status}${response.httpsStatus === undefined ? "" : ` · HTTP ${response.httpsStatus}`}`,
								]
							: [],
					),
				) ?? [];
			const items = [
				...authority.reasons.filter(reason => !authority.addresses.some(row => row.reason === reason)),
				...requests,
				...authority.addresses.map(
					row => `${row.address} · PQC readiness ${verdictLabel[row.verdict]} · ${row.reason}`,
				),
				...(observation?.addressGaps ?? []).map(({ address, reason }) => `${address} · ${reason}`),
				...(observation?.addresses ?? []).flatMap(address =>
					address.handshakes.map(row =>
						[
							address.address,
							row.offer,
							row.status,
							row.protocol,
							row.group,
							row.certificateValidation,
							row.httpsStatus === undefined ? undefined : `HTTP ${row.httpsStatus}`,
							row.clientCertificate,
							row.alert === undefined ? undefined : `TLS alert ${row.alert}`,
						]
							.filter(Boolean)
							.join(" · "),
					),
				),
			];
			sections.push({ kind: "list", title: `${authority.label} · address and handshake evidence`, items });
		}
	}
	return sections;
}

export function formatTlsInventory(inventory: InventoryAudit, report: TlsAuditReport): string {
	return inventorySections(inventory, report, inventoryRows(inventory, report), true)
		.map(section => {
			if (section.kind === "fields")
				return [
					section.title,
					...Object.entries(section.values).map(([label, value]) => `${label} · ${value}`),
				].join("\n");
			if (section.kind === "table")
				return [
					section.title,
					...section.rows.map(row => section.columns.map(({ key }) => `${key}: ${row[key]}`).join(" · ")),
				].join("\n");
			if (section.kind === "list") return [section.title, ...section.items].join("\n");
			return "";
		})
		.join("\n\n");
}
