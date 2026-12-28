import { expect, it } from "bun:test";
import { readAuditActivity } from "../src/services/xcsh-audit-activity";
import { prepareAuditActivity } from "../src/services/xcsh-audit-window";

const original = "can you check the audit log from the past three days and summarize which users are changing things";
const timestamp = Date.parse("2026-12-24T10:50:00.125Z");
const window = { startTime: "2026-12-21T10:50:00Z", endTime: "2026-12-24T10:50:00Z" };
const scope = { ...window, namespace: "demo" };
const row = {
	rpc: "ves.io.schema.views.http_loadbalancer.API.Replace",
	object_type: "ves.io.schema.views.http_loadbalancer.Object",
	object_namespace: "demo",
	object_name: "shop",
	rsp_code: 200,
	user: "writer@example.test",
	user_id: "fixture-uid",
};

it("prepares the original request with a 72-hour UTC window and only widens explicit scope", () => {
	expect(prepareAuditActivity(original, timestamp)).toEqual({ query: window });
	expect(prepareAuditActivity(`${original} across all namespaces?`, timestamp)).toEqual({
		query: { ...window, tenantWide: true },
	});
	expect(
		prepareAuditActivity("Who changed what from 2026-12-21T10:45:00Z to 2026-12-24T10:50:00Z in system?", timestamp),
	).toEqual({
		query: { startTime: "2026-12-21T10:45:00Z", endTime: "2026-12-24T10:50:00Z", tenantWide: true },
	});
	expect(prepareAuditActivity("Read the audit log to update the configuration", timestamp)).toBeUndefined();
});

it("deduplicates writes, preserves attribution, and counts failures and unknown outcomes separately", async () => {
	const reads: string[] = [];
	const report = await readAuditActivity(
		scope,
		async (path, payload) => {
			reads.push(path);
			if (reads.length === 1) {
				expect(payload).toMatchObject({ limit: 500, namespace: "demo" });
				return {
					status: 200,
					body: {
						total_hits: "4",
						logs: [row, { ...row, rpc: "Audit.Query", oper_name: "Create", method: "POST" }],
						scroll_id: "fixture-cursor",
					},
				};
			}
			expect(payload).toEqual({ namespace: "demo", scroll_id: "fixture-cursor" });
			return {
				status: 200,
				body: { total_hits: "4", logs: [row, { ...row, rsp_code: "403" }, { ...row, rsp_code: "unknown" }] },
			};
		},
		async () => ({
			status: 200,
			requestId: "iam-request",
			body: {
				items: [
					{ name: "uid-account", uid: "fixture-uid" },
					{ name: "different-account", email: row.user },
				],
			},
		}),
	);
	expect(reads).toEqual(["/api/data/namespaces/demo/audit_logs", "/api/data/namespaces/demo/audit_logs/scroll"]);
	expect(report).toMatchObject({
		scanned: 4,
		total: "4",
		coverage: "complete",
		successful: 1,
		failed: 1,
		unknown: 1,
		actors: [
			{
				uid: "fixture-uid",
				label: row.user,
				account: "uid-account",
				successful: 1,
				failed: 1,
				examples: [{ operation: "replace", name: "shop", namespace: "demo", kind: "http_loadbalancer" }],
			},
		],
	});
	expect(JSON.stringify(report)).not.toMatch(/fixture-cursor|different-account/);
});

it("uses case-sensitive identifiers with unique accounts and reports collisions or denied IAM access", async () => {
	const write = (user: string) => ({ ...row, user, user_id: undefined });
	const audit = async () => ({
		status: 200,
		body: {
			total_hits: 3,
			logs: [write("exact@example.test"), write("shared@example.test"), write("EXACT@example.test")],
		},
	});
	const report = await readAuditActivity(scope, audit, async () => ({
		status: 200,
		requestId: "iam-request",
		body: {
			items: [
				{ name: "first", email: "exact@example.test" },
				{ name: "second", email: "shared@example.test" },
				{ name: "shared@example.test" },
			],
		},
	}));
	expect(report.actors).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ label: "exact@example.test", account: "first" }),
			expect.objectContaining({ label: "shared@example.test", match: "ambiguous" }),
			expect.objectContaining({ label: "EXACT@example.test", match: "unmatched" }),
		]),
	);
	const denied = await readAuditActivity(scope, audit, async () => ({ status: 403, requestId: "denied" }));
	expect(denied).toMatchObject({ successful: 3, iam: "unavailable" });
	expect(denied.actors.every(actor => !actor.account)).toBe(true);
});

it("does not infer zero from an incomplete scan and avoids IAM for empty results", async () => {
	let pages = 0;
	const partial = await readAuditActivity({ ...scope, namespace: "system" }, async () => {
		const page = pages++;
		return {
			status: 200,
			body: {
				total_hits: 2040,
				scroll_id: "more",
				logs: Array.from({ length: 500 }, (_, index) => ({
					rpc: "Audit.Query",
					event_id: String(500 * page + index),
				})),
			},
		};
	});
	expect(pages).toBe(4);
	expect(partial).toMatchObject({
		scanned: 2000,
		total: "2040",
		coverage: "partial",
		successful: 0,
		iam: "not-needed",
	});
	const empty = await readAuditActivity(
		scope,
		async () => ({ status: 200, body: { total_hits: 0 } }),
		async () => {
			throw new Error("Unexpected IAM request");
		},
	);
	expect(empty).toMatchObject({ scanned: 0, total: "0", coverage: "complete", successful: 0, iam: "not-needed" });
});
