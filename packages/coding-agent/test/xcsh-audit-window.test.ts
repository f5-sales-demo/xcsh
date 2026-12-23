import { describe, expect, test } from "bun:test";
import { type AuditInput, type AuditRead, XcshAuditInvestigation } from "../src/services/xcsh-audit-history";
import { namedAuditTarget } from "../src/services/xcsh-audit-target";
import { isExpiredAuditQuestion } from "../src/services/xcsh-audit-window";

const NOW = Date.parse("2026-12-22T03:30:03Z");
const INPUT = {
	namespace: "shop",
	kind: "healthcheck",
	name: "checkout-hc",
	startTime: "2026-11-22T00:00:00Z",
	endTime: "2026-12-23T00:00:00Z",
};
const PATH = "/api/data/namespaces/shop/audit_logs";

function response(body: Record<string, unknown>) {
	return { status: 200, body };
}

function readHistory(input: AuditInput, read: AuditRead) {
	return new XcshAuditInvestigation().read(input, "retention-fixture", read, NOW);
}

function write(time: string) {
	return {
		time,
		object_namespace: INPUT.namespace,
		object_name: INPUT.name,
		object_type: "ves.io.schema.healthcheck.Object",
		rpc: "ves.io.schema.healthcheck.API.Replace",
	};
}

describe("XC audit query limits", () => {
	test.each([
		["Tuesday, December 15", "2026-12-15T05:00:00Z", "2026-12-16T05:00:00Z"],
		["March 8, 2026", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
		["November 1, 2026", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z"],
	])("resolves the full Toronto audit day for %s", (date, startTime, endTime) => {
		const text =
			"For this investigation, use December 20, 2026 at 15:00 UTC as now and shop as the active namespace. " +
			"The checkout monitor is checkout-hc. " +
			`Check checkout-hc configuration audit history for ${date}, Toronto time. Did the query find any matching writes?`;
		expect(namedAuditTarget(text)).toMatchObject({
			mode: "history",
			resource: { kind: "healthcheck", name: "checkout-hc" },
			namespace: "shop",
			window: { startTime, endTime },
		});
	});

	test("keeps the last fraction of the requested day and excludes the next midnight", async () => {
		const input = {
			...INPUT,
			mode: "history",
			excludeEnd: true,
			startTime: "2026-12-15T05:00:00Z",
			endTime: "2026-12-16T05:00:00Z",
		} as const;
		const finalWrite = "2026-12-16T04:59:59.999999999Z";
		const result = await readHistory(input, async (_method, _path, payload) => {
			expect(payload).toMatchObject({ start_time: input.startTime, end_time: input.endTime });
			return response({ total_hits: 2, logs: [write(input.endTime), write(finalWrite)] });
		});
		expect(result).toMatchObject({ history: { coverage: "complete", excludeEnd: true } });
		if (!("history" in result)) throw new Error(result.error);
		expect(result.history.changes.map(change => change.time)).toEqual([finalWrite]);
	});

	test("declines ambiguous and inconsistent local calendar dates", () => {
		for (const date of [
			"December 15, Toronto",
			"Monday, December 15, 2026, Toronto",
			"March 8, 2026, Invalid/Zone",
		]) {
			expect(
				namedAuditTarget(`Show audit history for the health check checkout-hc in namespace shop on ${date} time.`),
			).toBeUndefined();
		}
	});

	test.each([
		["Who last changed shop 31 days ago?", true],
		["What configuration changed in shop five weeks ago?", true],
		["The active namespace is shop. Who changed checkout-hc two months ago?", true],
		["Who changed shop 30 days ago?", false],
		["Who changed shop one month ago?", false],
		["What changed in shop over the last two months?", false],
		["What changed between 60 days ago and yesterday?", false],
		["Who changed the monitor that was created two months ago?", false],
		["What changed in shop yesterday? Who changed shop 8 weeks ago?", false],
		["Show the current configuration. Who changed shop 8 weeks ago?", false],
		["Who changed checkout-hc two months ago? Show checkout-hc now.", false],
	])("recognizes only a wholly expired attribution question: %s", (text, expected) => {
		expect(isExpiredAuditQuestion({ text, timestamp: NOW })).toBe(expected);
	});

	test("queries the retained part of a 31-day window and continues the same scan", async () => {
		const requests: [string, unknown][] = [];
		const result = await readHistory(INPUT, async (_method, path, payload) => {
			requests.push([path, payload]);
			return path === PATH
				? response({ total_hits: 2, logs: [write("2026-12-01T13:30:00Z")], scroll_id: "fixture-scroll" })
				: response({ total_hits: 2, logs: [write("2026-11-30T13:30:00Z")] });
		});
		expect(requests).toEqual([
			[
				PATH,
				{
					namespace: INPUT.namespace,
					query: "{}",
					start_time: "2026-11-22T03:30:03Z",
					end_time: "2026-12-22T03:30:03Z",
					limit: 100,
					sort: "DESCENDING",
					scroll: true,
				},
			],
			[`${PATH}/scroll`, { namespace: INPUT.namespace, scroll_id: "fixture-scroll" }],
		]);
		expect(result).toMatchObject({
			history: {
				requestedWindow: { startTime: INPUT.startTime, endTime: INPUT.endTime },
				startTime: "2026-11-22T03:30:03Z",
				endTime: "2026-12-22T03:30:03Z",
				coverage: "partial",
				scanned: 2,
				matching: "2",
			},
		});
		if (!("history" in result)) throw new Error(result.error);
		expect(result.history.changes).toHaveLength(2);
	});

	test("preserves a request at the exact 720-hour API limit", async () => {
		const input = { ...INPUT, endTime: "2026-12-22T00:00:00Z" };
		const result = await readHistory(input, async (_method, _path, payload) => {
			expect(payload).toMatchObject({ start_time: input.startTime, end_time: input.endTime });
			return response({ total_hits: 0 });
		});
		expect(result).toMatchObject({ history: { coverage: "complete", scanned: 0, matching: "0" } });
	});

	test("clips a 720-hour-plus-one-second request and preserves the in-range end", async () => {
		const input = { ...INPUT, endTime: "2026-12-22T00:00:01Z" };
		const result = await readHistory(input, async (_method, _path, payload) => {
			expect(payload).toMatchObject({ start_time: "2026-11-22T03:30:03Z", end_time: input.endTime });
			return response({ total_hits: 0 });
		});
		expect(result).toMatchObject({ history: { coverage: "partial", scanned: 0, matching: "0" } });
	});

	test.each([
		["2026-10-01T00:00:00Z", "2026-11-21T00:00:00Z"],
		["2026-12-23T00:00:00Z", "2027-02-01T00:00:00Z"],
		["2026-10-01T00:00:00Z", "2026-11-22T03:30:12Z"],
	])("explains an overlength window with no queryable overlap", async (startTime, endTime) => {
		const result = await readHistory({ ...INPUT, startTime, endTime }, async () => {
			throw new Error("The unqueryable window must not dispatch");
		});
		expect(result).toHaveProperty("error", expect.stringContaining("30 days"));
	});

	test("resumes the same clipped activity bounds when the clock advances", async () => {
		const audit = new XcshAuditInvestigation();
		const { namespace, startTime, endTime } = INPUT;
		const input = { namespace, startTime, endTime, mode: "activity", pageSize: 1 } as const;
		const requests: [string, unknown][] = [];
		const read: AuditRead = async (_method, path, payload) => {
			requests.push([path, payload]);
			const page = requests.length;
			return response({ total_hits: 4, logs: [write(`2026-12-01T13:30:0${page}Z`)], scroll_id: `scroll-${page}` });
		};
		expect(await audit.read(input, "activity", read, NOW)).toMatchObject({
			history: { canContinue: true, startTime: "2026-11-22T03:30:03Z", endTime: "2026-12-22T03:30:03Z" },
		});
		expect(await audit.read({ ...input, continue: true }, "activity", read, NOW + 60_000)).toMatchObject({
			history: {
				requestedWindow: { startTime, endTime },
				startTime: "2026-11-22T03:30:03Z",
				endTime: "2026-12-22T03:30:03Z",
				coverage: "partial",
				scanned: 4,
			},
		});
		expect(requests.at(-1)).toEqual([`${PATH}/scroll`, { namespace, scroll_id: "scroll-3" }]);
	});
});
