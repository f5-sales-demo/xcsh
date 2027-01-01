const atiMonitoring = "/web/workspaces/ati/monitoring/";
const dashboardOptions = {
	"dashboard/age": { itemUnit: "w", numItems: 11 },
	"dashboard/asn": { numItems: 11 },
	"dashboard/country": {},
	"dashboard/session": { itemUnit: "5m", numItems: 13 },
	"dashboard/ua": { numItems: 11 },
	"dashboard/unique": { itemUnit: "h" },
} as const;
const botOperations = ["bot/asn", "bot/transactions", "bot/urls"] as const;
type DashboardOperation = keyof typeof dashboardOptions;
type AtiOperation = DashboardOperation | (typeof botOperations)[number];

export function atiSurveyReads(prefix: string, path: string): ReadonlyMap<string, AtiOperation> | undefined {
	const operations =
		path === atiMonitoring + "dashboard"
			? (Object.keys(dashboardOptions) as DashboardOperation[])
			: path === atiMonitoring + "bot-assessment"
				? botOperations
				: undefined;
	return (
		operations &&
		new Map(operations.map(operation => [`${prefix}/api/shape/dip/namespaces/system/${operation}`, operation]))
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function decodeAtiBody(value: unknown): Buffer | undefined {
	if (typeof value !== "string" || !value.length) return undefined;
	const bytes = Buffer.from(value, "base64");
	if (bytes.toString("base64") === value) return bytes;
}

function isEpoch(value: unknown, minimum: number, maximum: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum;
}

function atiRequestData(envelope: unknown): Record<string, unknown> | undefined {
	if (!isRecord(envelope) || Object.keys(envelope).length !== 1) return undefined;
	const bytes = decodeAtiBody(envelope.body);
	if (!bytes) return undefined;
	try {
		const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		if (isRecord(decoded) && Object.keys(decoded).length === 1 && isRecord(decoded.data)) return decoded.data;
	} catch {
		return undefined;
	}
}

export function validAtiSurveyRead(envelope: Record<string, unknown>, operation: AtiOperation): boolean {
	const data = atiRequestData(envelope);
	if (!data) return false;
	return validAtiData(data, operation);
}

function validAtiData(data: Record<string, unknown>, operation: AtiOperation): boolean {
	const fields = Object.keys(data).length;
	if (operation === "dashboard/unique" && fields === 0) return true;
	if (!isEpoch(data._updatedAt, 1_000_000_000_000, 9_999_999_999_999)) return false;
	if (operation === "bot/asn" || operation === "bot/transactions" || operation === "bot/urls") {
		const observedRange =
			(data.timeSpan === "1d" && data.itemUnit === "h") ||
			(operation === "bot/transactions" && data.timeSpan === "30d" && data.itemUnit === "d");
		return (
			fields === 6 &&
			observedRange &&
			data.update === true &&
			data.updateThreshold === 60 &&
			isEpoch(data.endTime, 1_000_000_000, 9_999_999_999)
		);
	}
	const options = Object.entries(dashboardOptions[operation]);
	return (
		fields === options.length + 2 && data.timeSpan === "24h" && options.every(([key, value]) => data[key] === value)
	);
}

export function atiMonthlyQuery(postData: string | undefined): { endTime: number; provisional: boolean } | undefined {
	if (!postData) return undefined;
	try {
		const data = atiRequestData(JSON.parse(postData));
		if (
			!data ||
			data.timeSpan !== "30d" ||
			data.itemUnit !== "d" ||
			!isEpoch(data.endTime, 1_000_000_000, 9_999_999_999)
		)
			return undefined;
		if (Object.keys(data).length === 3) return { endTime: data.endTime, provisional: true };
		if (validAtiData(data, "bot/transactions")) return { endTime: data.endTime, provisional: false };
	} catch {
		return undefined;
	}
}

export type AtiMonthlyRead = {
	sequence: number;
	navigation: number;
	action: string;
	query?: ReturnType<typeof atiMonthlyQuery>;
	cancelledAfter?: number;
	inspected?: true;
};

// The dashboard cancels its provisional monthly query while applying the
// report controls. Require one later, inspected full query of the same window.
export function confirmedAtiMonthlyCancellations(reads: Iterable<AtiMonthlyRead>): Set<number> {
	const evidence = [...reads];
	const confirmed = new Set<number>();
	const usedReplacements = new Set<number>();
	for (const read of evidence) {
		const { query, cancelledAfter } = read;
		if (!query?.provisional || cancelledAfter === undefined || read.inspected) continue;
		const replacement = evidence.find(
			candidate =>
				candidate.sequence > cancelledAfter &&
				candidate.navigation === read.navigation &&
				candidate.action === read.action &&
				candidate.inspected &&
				candidate.query?.provisional === false &&
				candidate.query.endTime === query.endTime &&
				!usedReplacements.has(candidate.sequence),
		);
		if (!replacement) continue;
		usedReplacements.add(replacement.sequence);
		confirmed.add(read.sequence);
	}
	return confirmed;
}

export function atiSurveyResponseBytes(contents: Uint8Array): Buffer | undefined {
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	try {
		const envelope: unknown = JSON.parse(utf8.decode(contents));
		if (
			!isRecord(envelope) ||
			(envelope.status !== undefined && envelope.status !== "200" && envelope.status !== 200)
		)
			return;
		const bytes = decodeAtiBody(envelope.body);
		if (!bytes) return;
		const first = utf8.decode(bytes).trimStart()[0];
		if (first === "{" || first === "[") return bytes;
	} catch {
		return undefined;
	}
}
