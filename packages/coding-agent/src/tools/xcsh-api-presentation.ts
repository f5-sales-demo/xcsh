import type { XcshQueryKind } from "../services/xcsh-api-paths";

type Fields = Record<string, unknown>;

export function apiFields(value: unknown): Fields | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : undefined;
}

export function parseApiJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

export function displayApiText(text: string, limit = 180): string {
	const clean = text
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.trim();
	return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

function scalar(value: unknown): string | undefined {
	if (typeof value === "string") return displayApiText(value) || undefined;
	if (typeof value === "boolean" || typeof value === "number") return String(value);
}

export function sensitiveField(key: string): boolean {
	const name = key.replace(/[^a-z0-9]/gi, "").toLowerCase();
	if (/^maxcredentialsexpiry(?:seconds)?$/.test(name)) return false;
	return (
		/headers?|password|passphrase|token|credential|secret|cookie|authorization|privatekey|apikey|cursor|scrollid|sortvalues|lastdocid|searchafter/.test(
			name,
		) ||
		/^(?:body|reqbody|rspbody|requestbody|responsebody|continue|continuation|nextpage|nextpagetoken|pagecookie)$/.test(
			name,
		)
	);
}

export function hasContinuation(body: Fields): boolean {
	return Object.entries(body).some(
		([key, value]) =>
			/^(?:scroll_id|next_page|next_page_token|continuation|cursor|continue|last_sort_values|sort_values|search_after)$/.test(
				key,
			) &&
			(typeof value === "string"
				? !!value
				: Array.isArray(value)
					? value.length > 0
					: !!apiFields(value) && Object.keys(value as Fields).length > 0),
	);
}

/** Remove terminal control sequences while preserving printable response text. */
export function stripApiTerminalControls(text: string): string {
	return text
		.replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
		.replace(/(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/g, "")
		.replace(/[\p{Cc}\p{Cf}]/gu, character => (character === "\n" ? "\n" : " "));
}

/** Mask opaque credentials and escape sequences including string controls spanning lines. */
export function safeApiText(text: string): string {
	return stripApiTerminalControls(
		text.replace(
			/-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n]*PRIVATE KEY-----|$)/gi,
			"[Private key redacted]",
		),
	)
		.replace(/\b(?:Bearer|APIToken|Basic) +[A-Za-z0-9+/_~=.-]+/gi, "[Credential redacted]")
		.replace(/https?:\/\/[^\s/@]+:[^\s/@]+@[^\s"'<>]+/gi, "[Credential URL redacted]")
		.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[Token redacted]")
		.replace(/^.*$/gm, line => {
			for (const match of line.matchAll(/["']?([\w-]+)["']?[ \t]*[:=]/g)) {
				if (sensitiveField(match[1]!) && !/^\s*\[Redacted\]\s*$/.test(line.slice(match.index + match[0].length)))
					return `${line.slice(0, match.index)}[Sensitive value redacted]`;
			}
			return line;
		})
		.trim();
}

/** Decode saved JSON strings and walk all retained values without a call-stack or depth limit. */
export function fullApiEvidence(value: unknown): string[] {
	const lines: string[] = [];
	const work: { value: unknown; label: string }[] = [{ value, label: "" }];
	while (work.length) {
		const item = work.pop()!;
		let entry = item.value;
		if (typeof entry === "string" && /^[{[]/.test(entry.trimStart())) {
			const decoded = parseApiJson(entry);
			if (decoded !== undefined) entry = decoded;
		}
		const object = apiFields(entry);
		const children = object
			? Object.entries(object)
			: Array.isArray(entry)
				? entry.map((child, i) => [i + 1, child] as const)
				: [];
		if (children.length) {
			for (let index = children.length - 1; index >= 0; index--) {
				const [key, child] = children[index]!;
				const label =
					typeof key === "number"
						? `${item.label}[${key}]`
						: [item.label, safeApiText(key)].filter(Boolean).join(".");
				work.push({
					label,
					value:
						typeof key === "string" &&
						sensitiveField(key) &&
						!(key === "search_after" && typeof child === "boolean")
							? "[Redacted]"
							: child,
				});
			}
			continue;
		}
		const text =
			entry === null
				? "Unset"
				: Array.isArray(entry)
					? "Empty list"
					: object
						? "Empty object"
						: typeof entry === "string"
							? safeApiText(entry)
							: scalar(entry);
		if (text !== undefined) lines.push(item.label ? `${item.label}: ${text}` : text);
	}
	return lines;
}

export function xcshQueryCollectionCoverage(kind: XcshQueryKind, body: Fields): string[] | undefined {
	if (kind !== "graph" && kind !== "billing-summary" && kind !== "billing-details" && kind !== "app-inventory") return;

	const graph = apiFields(body.data);
	const collections =
		kind === "graph"
			? { Nodes: graph?.nodes, Edges: graph?.edges }
			: kind === "billing-summary"
				? { "Usage summary items": body.usage_summary_items }
				: kind === "billing-details"
					? { "Usage series": body.usage_data }
					: {
							"HTTP load balancers": apiFields(body.http_loadbalancers)?.httplb_results,
							"TCP load balancers": apiFields(body.tcp_loadbalancers)?.tcplb_results,
							"UDP load balancers": apiFields(body.udp_loadbalancers)?.udplb_results,
							"CDN load balancers": apiFields(body.cdn_loadbalancers)?.cdnlb_results,
						};
	const lines = Object.entries(collections).map(([label, items]) =>
		Array.isArray(items) ? `${label} returned: ${items.length}` : `${label}: coverage unavailable`,
	);
	if (hasContinuation(body)) lines.push("Continuation available");
	return lines;
}

const REQUEST_FIELDS = [
	"start_time",
	"end_time",
	"limit",
	"sort",
	"sort_by",
	"step",
	"group_by",
	"namespace",
	"scroll",
	"search_after",
];

export function apiRequestEvidence(url: string | undefined, payload: unknown): string[] {
	const fields = apiFields(payload);
	let params: URLSearchParams | undefined;
	try {
		if (url) params = new URL(url, "https://xcsh.invalid").searchParams;
	} catch {
		// Older sessions may lack a resolved URL.
	}
	const request: Fields = {};
	for (const key of REQUEST_FIELDS) {
		const value = fields?.[key] ?? params?.get(key);
		if (value !== undefined && value !== null && (key !== "search_after" || typeof value === "boolean"))
			request[key] = value;
	}
	const formats = params?.getAll("response_format") ?? [];
	const [format] = formats;
	if (format !== undefined) {
		request.response_format =
			formats.length > 1
				? "Multiple values supplied"
				: /^(?:[A-Z][A-Z0-9_]{0,63}|[0-9]{1,10})$/.test(format)
					? format
					: "Invalid value";
	}
	const filter = scalar(fields?.query ?? fields?.filter ?? params?.get("filter") ?? params?.get("query"));
	if (filter) {
		const recognized = [
			...filter.matchAll(
				/(?:^|[,{\s])((?:vh_name|virtual_host|sec_event_type|rsp_code|req_method)\s*(?:!=|=~|!~|=)\s*"[^"]*")/g,
			),
		].map(match => match[1]);
		request.filter = recognized.length ? recognized.join(", ") : "Applied";
	}
	if (fields?.label_filter) request.label_filter = "Applied";
	if (Array.isArray(fields?.filters)) request.filters = `${fields.filters.length} applied`;
	if (fields?.aggs) request.aggregations = Object.keys(apiFields(fields.aggs) ?? {});
	if (
		(fields && hasContinuation(fields)) ||
		(params && [...params.keys()].some(key => /^(?:scroll_id|sort_values|next_page|cursor)$/.test(key)))
	)
		request.continuation = "Supplied";
	return Object.keys(request).length ? fullApiEvidence(request) : [];
}
