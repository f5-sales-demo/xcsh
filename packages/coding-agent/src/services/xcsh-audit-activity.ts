import { apiFields, displayApiText, parseApiJson } from "../tools/xcsh-api-presentation";
import { auditMatching, auditRowIdentity } from "./xcsh-audit-cursors";
import { auditKind, auditString, isAuditWrite, recordedAuditOperation } from "./xcsh-audit-history";
import type { AuditWindow } from "./xcsh-audit-window";
import { type IamRead, parseIamUserAccounts } from "./xcsh-iam";
import { iamCollections } from "./xcsh-iam-paths";

type AuditScope = AuditWindow & { namespace: string };
type AuditRead = (
	path: string,
	body: unknown,
	signal: AbortSignal,
) => Promise<{
	status: number;
	body?: unknown;
	requestId?: string;
}>;
type Change = { operation: string; namespace: string; kind: string; name: string };
type Actor = {
	uid?: string;
	label?: string;
	account?: string;
	match?: "matched" | "ambiguous" | "unmatched";
	successful: number;
	failed: number;
	unknown: number;
	examples: Change[];
};
type Receipt = { path: string; method: "GET" | "POST"; status: number; requestId?: string; total?: string };
export type AuditActivity = AuditScope & {
	scanned: number;
	total?: string;
	coverage: "complete" | "partial" | "unavailable";
	successful: number;
	failed: number;
	unknown: number;
	actors: Actor[];
	iam: "complete" | "unavailable" | "not-needed";
	receipts: Receipt[];
};

const PAGE_LIMIT = 4;
const PAGE_SIZE = 500;
const EXAMPLE_LIMIT = 3;
const TIME_LIMIT_MS = 12_000;

function text(value?: string | null): string | undefined {
	return value ? displayApiText(value, 253) || undefined : undefined;
}

function collectWrite(report: AuditActivity, actors: Map<string, Actor>, row: Record<string, unknown>): boolean {
	const operation = recordedAuditOperation(row)?.toLowerCase();
	if (!operation) return /^(?:GET|HEAD)$/i.test(auditString(row, "method") ?? "");
	if (!isAuditWrite(operation)) return true;

	const uid = auditString(row, "user_uid") ?? auditString(row, "user_id");
	const label = auditString(row, "user");
	const key = JSON.stringify(uid ? ["uid", uid] : ["label", label]);
	const actor = actors.get(key) ?? { uid, label, successful: 0, failed: 0, unknown: 0, examples: [] };
	actors.set(key, actor);
	const code = auditString(row, "rsp_code");
	const outcome = /^2\d\d$/.test(code ?? "") ? "successful" : /^[45]\d\d$/.test(code ?? "") ? "failed" : "unknown";
	report[outcome]++;
	actor[outcome]++;
	if (outcome === "successful" && actor.examples.length < EXAMPLE_LIMIT) {
		const kind = text(auditKind(auditString(row, "object_type") ?? ""));
		const name = text(auditString(row, "object_name"));
		const namespace = text(auditString(row, "object_namespace"));
		if (kind && name && namespace) {
			const example = { operation, namespace, kind, name };
			if (
				!actor.examples.some(
					change =>
						change.operation === operation &&
						change.namespace === namespace &&
						change.kind === kind &&
						change.name === name,
				)
			)
				actor.examples.push(example);
		}
	}
	return true;
}

async function attributeActors(report: AuditActivity, read: IamRead, signal: AbortSignal): Promise<void> {
	const path = iamCollections.users.path;
	const receipt: Receipt = { method: "GET", path, status: 0 };
	report.receipts.push(receipt);
	const result = await read(path, signal);
	receipt.status = result.status;
	receipt.requestId = result.requestId;
	if (result.status !== 200) return;
	const inventory = parseIamUserAccounts(result.body);
	if (inventory.completeness !== "complete") return;
	report.iam = "complete";
	type Account = (typeof inventory.rows)[number];
	const uids = new Map<string, Set<Account>>();
	const configured = new Map<string, Set<Account>>();
	const index = (map: Map<string, Set<Account>>, key: string | null, account: Account) => {
		if (!key) return;
		const matches = map.get(key) ?? new Set<Account>();
		matches.add(account);
		map.set(key, matches);
	};
	for (const account of inventory.rows) {
		index(uids, account.uid, account);
		index(configured, account.name, account);
		index(configured, account.email, account);
	}
	for (const actor of report.actors) {
		const byUid = actor.uid ? uids.get(actor.uid) : undefined;
		// An exact identifier can fill a missing IAM UID. A different recorded UID bars that match.
		const byLabel = actor.label ? configured.get(actor.label) : undefined;
		const matches = byUid ?? [...(byLabel ?? [])].filter(account => !actor.uid || !account.uid);
		const candidates = [...matches];
		const account = candidates.length === 1 ? text(candidates[0]?.name) : undefined;
		actor.account = account;
		actor.match = account ? "matched" : candidates.length > 1 ? "ambiguous" : "unmatched";
	}
}

export async function readAuditActivity(
	input: AuditScope,
	read: AuditRead,
	readIam?: IamRead,
	signal?: AbortSignal,
): Promise<AuditActivity> {
	const deadline = AbortSignal.timeout(TIME_LIMIT_MS);
	const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const { namespace, startTime, endTime } = input;
	const path = `/api/data/namespaces/${namespace}/audit_logs`;
	const report: AuditActivity = {
		...input,
		scanned: 0,
		coverage: "unavailable",
		successful: 0,
		failed: 0,
		unknown: 0,
		actors: [],
		iam: "not-needed",
		receipts: [],
	};
	const seen = new Set<string>();
	const actors = new Map<string, Actor>();
	let cursor: string | undefined;
	let consistent = true;
	for (let page = 0; page < PAGE_LIMIT && !requestSignal.aborted; page++) {
		const route = cursor ? `${path}/scroll` : path;
		const receipt: Receipt = { method: "POST", path: route, status: 0 };
		report.receipts.push(receipt);
		const result = await read(
			route,
			cursor
				? { namespace, scroll_id: cursor }
				: {
						namespace,
						query: "{}",
						start_time: startTime,
						end_time: endTime,
						limit: PAGE_SIZE,
						sort: "DESCENDING",
						scroll: true,
					},
			requestSignal,
		).catch(() => undefined);
		if (!result) break;
		receipt.status = result.status;
		receipt.requestId = result.requestId;
		const body = result.status === 200 && apiFields(result.body);
		if (!body) break;
		const total = auditMatching(body.total_hits);
		receipt.total = total;
		if (page === 0) report.total = total;
		else if (total !== undefined && total !== report.total) consistent = false;
		const rows = Array.isArray(body.logs) ? body.logs : total === "0" ? [] : undefined;
		if (!rows) break;
		report.coverage = "partial";
		consistent &&= rows.length <= PAGE_SIZE;
		for (const row of rows.slice(0, PAGE_SIZE)) {
			if (requestSignal.aborted) break;
			const entry = apiFields(typeof row === "string" ? parseApiJson(row) : row);
			const eventId = entry && auditString(entry, "event_id");
			const key = eventId ? `event:${eventId}` : auditRowIdentity(entry ?? row);
			if (seen.has(key)) continue;
			seen.add(key);
			report.scanned++;
			if (!entry || !collectWrite(report, actors, entry)) consistent = false;
		}
		if (report.total !== undefined && BigInt(report.scanned) >= BigInt(report.total)) {
			if (consistent && !requestSignal.aborted && String(report.scanned) === report.total)
				report.coverage = "complete";
			break;
		}
		cursor = typeof body.scroll_id === "string" && body.scroll_id ? body.scroll_id : undefined;
		if (!cursor || !rows.length) break;
	}
	signal?.throwIfAborted();
	report.actors = [...actors.values()].sort((a, b) => b.successful - a.successful || b.failed - a.failed);
	if (report.actors.some(actor => actor.uid || actor.label)) {
		report.iam = "unavailable";
		if (readIam && !requestSignal.aborted) await attributeActors(report, readIam, requestSignal).catch(() => {});
	}
	signal?.throwIfAborted();
	for (const actor of report.actors) {
		actor.uid = text(actor.uid);
		actor.label = text(actor.label);
	}
	return report;
}

export function auditActivityFacts(report: AuditActivity): string {
	return JSON.stringify({
		namespace: report.namespace,
		startTime: report.startTime,
		endTime: report.endTime,
		scanned: report.scanned,
		total: report.total,
		coverage: report.coverage,
		successful: report.successful,
		failed: report.failed,
		unknown: report.unknown,
		recordedActors: report.actors.filter(actor => actor.uid || actor.label).length,
		iamMatches: report.actors.filter(actor => actor.match === "matched").length,
	});
}
