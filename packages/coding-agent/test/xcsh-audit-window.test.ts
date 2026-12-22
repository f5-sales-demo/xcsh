import { describe, expect, test } from "bun:test";
import { readXcshAuditHistory } from "../src/services/xcsh-audit-history";

const NOW = Date.parse("2026-12-22T03:30:03Z");
const INPUT = {
	namespace: "shop",
	kind: "healthcheck",
	name: "checkout-hc",
	startTime: "2026-11-22T00:00:00Z",
	endTime: "2026-12-23T00:00:00Z",
};
const PATH = "/api/data/namespaces/shop/audit_logs";

function response(body: object) {
	return { content: [{ type: "text" as const, text: `HTTP 200\n\n${JSON.stringify(body)}` }] };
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
	test("queries the retained part of a 31-day window and continues the same scan", async () => {
		const requests: [string, unknown][] = [];
		const result = await readXcshAuditHistory(
			INPUT,
			async (path, payload) => {
				requests.push([path, payload]);
				return path === PATH
					? response({ total_hits: 2, logs: [write("2026-12-01T13:30:00Z")], scroll_id: "fixture-scroll" })
					: response({ total_hits: 2, logs: [write("2026-11-30T13:30:00Z")] });
			},
			NOW,
		);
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
		const result = await readXcshAuditHistory(
			input,
			async (_path, payload) => {
				expect(payload).toMatchObject({ start_time: input.startTime, end_time: input.endTime });
				return response({ total_hits: 0 });
			},
			NOW,
		);
		expect(result).toMatchObject({ history: { coverage: "complete", scanned: 0, matching: "0" } });
	});

	test("clips a 720-hour-plus-one-second request and preserves the in-range end", async () => {
		const input = { ...INPUT, endTime: "2026-12-22T00:00:01Z" };
		const result = await readXcshAuditHistory(
			input,
			async (_path, payload) => {
				expect(payload).toMatchObject({ start_time: "2026-11-22T03:30:03Z", end_time: input.endTime });
				return response({ total_hits: 0 });
			},
			NOW,
		);
		expect(result).toMatchObject({ history: { coverage: "partial", scanned: 0, matching: "0" } });
	});

	test.each([
		["2026-10-01T00:00:00Z", "2026-11-21T00:00:00Z"],
		["2026-12-23T00:00:00Z", "2027-02-01T00:00:00Z"],
		["2026-10-01T00:00:00Z", "2026-11-22T03:30:12Z"],
	])("explains an overlength window with no queryable overlap", async (startTime, endTime) => {
		const result = await readXcshAuditHistory(
			{ ...INPUT, startTime, endTime },
			async () => {
				throw new Error("The unqueryable window must not dispatch");
			},
			NOW,
		);
		expect(result).toHaveProperty("error", expect.stringContaining("30 days"));
	});
});
