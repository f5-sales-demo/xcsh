export const TRANSIT_USAGE = "/web/workspaces/ddos-and-transit-services/secure_backbone/transit_usage";
export const TRANSIT_USAGE_LANDING = TRANSIT_USAGE + "/interface_list";
const fields = ["IN_THROUGHPUT_BYTES", "OUT_THROUGHPUT_BYTES", "IN_THROUGHPUT_PACKETS", "OUT_THROUGHPUT_PACKETS"];

export function transitUsageLanding(path: string) {
	return path === TRANSIT_USAGE || path === TRANSIT_USAGE_LANDING ? TRANSIT_USAGE_LANDING : undefined;
}

export function transitUsageReadPaths(prefix: string): readonly [string, string] {
	const base = prefix + "/api/data/namespaces/system/infraprotect";
	return [base + "/transit_usage", base + "/bgp_peer_status"];
}

export function validTransitUsageRead(value: Record<string, unknown>, path: string): boolean {
	if (value.namespace !== "system") return false;
	if (path.endsWith("/bgp_peer_status")) return Object.keys(value).length === 1;
	const { start_time: start, end_time: end, step, group_by: group, field_selector: selected } = value;
	if (
		Object.keys(value).length !== 6 ||
		step !== "15m" ||
		!Array.isArray(group) ||
		group.length !== 1 ||
		group[0] !== "CIRCUIT_ID" ||
		!Array.isArray(selected) ||
		selected.length !== fields.length ||
		!fields.every((field, index) => selected[index] === field) ||
		typeof start !== "string" ||
		typeof end !== "string" ||
		!/^\d+$/.test(start) ||
		!/^\d+$/.test(end)
	)
		return false;
	const from = Number(start);
	const to = Number(end);
	return (
		Number.isSafeInteger(from) &&
		from > 0 &&
		Number.isSafeInteger(to) &&
		to - from === 86_400 &&
		to <= Math.floor(Date.now() / 1000) + 120
	);
}
