import { describe, expect, it } from "bun:test";
import { XcshAuditInvestigation } from "../src/services/xcsh-audit-history";

const scope = {
	namespace: "shop",
	startTime: "2026-12-20T13:00:00Z",
	endTime: "2026-12-20T15:00:00Z",
} as const;
const monitor = { kind: "healthcheck", name: "checkout-hc" };
const pool = { kind: "origin_pool", name: "checkout-pool" };
const alex = "alex@example.test";
const priya = "priya@example.test";

function row(id: string, fields: Record<string, unknown> = {}) {
	return {
		messageid: id,
		object_namespace: "shop",
		object_type: "ves.io.schema.healthcheck.Object",
		object_name: "checkout-hc",
		rpc: "ves.io.schema.healthcheck.API.Replace",
		time: "2026-12-20T14:00:00.000000001Z",
		user: alex,
		rsp_code: 200,
		oper_diff: '@@ -1 +1 @@\n-  "timeout": 5,\n+  "timeout": 10,',
		...fields,
	};
}

function response(logs: unknown[], total = logs.length, cursor?: string) {
	return { body: { logs, total_hits: total, scroll_id: cursor }, status: 200 };
}

describe("XC audit investigations", () => {
	it("resumes an unconsumed cursor after a local request limit", async () => {
		const service = new XcshAuditInvestigation();
		const input = { ...scope, mode: "activity", pageSize: 1 } as const;
		const first = await service.read(input, "fixture", async (_method, path) =>
			path.endsWith("/scroll") ? { status: 0, limited: true } : response([row("first")], 2, "unconsumed"),
		);
		expect(first).toMatchObject({
			history: { coverage: "partial", scanned: 1, canContinue: true, problems: ["request limit"] },
		});
		if (!("history" in first)) throw new Error(first.error);
		expect(first.history.pages).toHaveLength(1);
		expect(JSON.stringify(first)).not.toContain("unconsumed");

		const second = await service.read({ ...input, continue: true }, "fixture", async (_method, path, body) => {
			expect(path).toBe("/api/data/namespaces/shop/audit_logs/scroll");
			expect(body).toEqual({ namespace: "shop", scroll_id: "unconsumed" });
			return response([row("second")], 2);
		});
		expect(second).toMatchObject({
			history: { coverage: "complete", scanned: 2, previouslyScanned: 1, canContinue: false },
		});
	});

	it("applies compound activity filters to each event, including clock bounds", async () => {
		const second = { object_type: "ves.io.schema.origin_pool.Object", object_name: pool.name, user: priya };
		const logs = [
			row("first", { time: scope.startTime }),
			row("second", second),
			row("wrong-actor", { user: "other@example.test" }),
			row("wrong-type", { object_type: "ves.io.schema.origin_pool.Object" }),
			row("wrong-object", { object_name: "other" }),
			row("failed", { rsp_code: 403 }),
			row("boundary", { time: scope.endTime }),
			row("too-early", { time: "2026-12-20T12:59:59Z" }),
			row("wrong-namespace", { object_namespace: "other" }),
			row("unverified-time", { time: undefined }),
		];
		const result = await new XcshAuditInvestigation().read(
			{
				...scope,
				mode: "activity",
				actors: [alex, priya],
				resources: [monitor, pool],
				outcome: "successful",
				excludeEnd: true,
			},
			"fixture",
			async () => response(logs),
		);
		expect(result).toMatchObject({
			history: {
				coverage: "partial",
				problems: ["unavailable event time"],
				changes: [
					{ actor: priya, resource: pool },
					{ actor: alex, resource: monitor },
				],
			},
		});
	});

	it("chooses the latest successful field change and preserves nanosecond ties", async () => {
		const logs = [
			row("failed", { rsp_code: 403, time: "2026-12-20T14:05:00Z" }),
			row("read", { rpc: "ves.io.schema.healthcheck.API.Get", method: "POST" }),
			row("older", { time: "2026-12-20T14:00:00Z" }),
			row("latest-a"),
			row("latest-b", { user: priya }),
		];
		const read = async (_method: string, path: string) =>
			path.includes("/api/data/") ? response(logs) : { status: 404 };
		const result = await new XcshAuditInvestigation().read(
			{ ...scope, ...monitor, mode: "latest", field: "timeout" },
			"fixture",
			read,
		);
		expect(result).toMatchObject({
			history: {
				coverage: "complete",
				changes: [
					{ actor: alex, outcome: "successful", fields: [{ field: "timeout", before: "5", after: "10" }] },
					{ actor: priya, outcome: "successful" },
				],
			},
		});
	});

	it.each(["nested", "flattened"])("matches a qualified field in a %s diff", async format => {
		const nested = ["@@ -1 +1 @@", '   "spec": {', '-    "timeout": 5,', '+    "timeout": 10,', "   },"].join("\n");
		const metadata = ["@@ -1 +1 @@", '   "metadata": {', '-    "timeout": 20,', '+    "timeout": 30,', "   },"].join(
			"\n",
		);
		const logs = [
			row("wrong-field", { time: "2026-12-20T14:10:00Z", user: priya, oper_diff: metadata }),
			row("intended", format === "nested" ? { oper_diff: nested } : {}),
		];
		const result = await new XcshAuditInvestigation().read(
			{ ...scope, ...monitor, mode: "latest", field: "spec.timeout" },
			"fixture",
			async (_method, path) => (path.includes("/api/data/") ? response(logs) : { status: 404 }),
		);
		expect(result).toMatchObject({
			history: {
				field: "spec.timeout",
				changes: [{ actor: alex, fields: [{ field: "timeout", before: "5", after: "10" }] }],
			},
		});
	});

	it("filters an OR of recorded actors and resources, with deduplication and exact namespace", async () => {
		const same = row("same", { user: priya, object_type: "origin_pool", object_name: pool.name });
		const logs = [
			row("staging", { object_namespace: "staging" }),
			row("absent-status", { rsp_code: undefined }),
			row("unrelated", { object_name: "other" }),
			JSON.stringify(same),
			same,
			row("named", { user: alex, rpc: "Create", rsp_code: 201 }),
		];
		const result = await new XcshAuditInvestigation().read(
			{ ...scope, mode: "activity", actors: [alex, priya], resources: [monitor, pool], outcome: "successful" },
			"fixture",
			async () => response(logs),
		);
		expect(result).toMatchObject({
			history: {
				scanned: 5,
				coverage: "partial",
				problems: ["repeated evidence"],
				changes: [
					{ actor: priya, resource: pool },
					{ actor: alex, operation: "Create", resource: monitor },
				],
			},
		});
	});

	it("continues in the original scope and sends no request on a foreign or expired continuation", async () => {
		const audit = new XcshAuditInvestigation();
		const input = { ...scope, mode: "activity" as const };
		let requests = 0;
		const read = async (_method: string, path: string, body?: unknown) => {
			requests++;
			if (path.endsWith("/scroll")) {
				expect(body).toEqual({ namespace: "shop", scroll_id: "private-cursor" });
				return { status: 410 };
			}
			return response([row("first")], 1000, "private-cursor");
		};
		const first = await audit.read(input, "first-tenant", read);
		expect(first).toMatchObject({
			history: { coverage: "partial", canContinue: false, pages: [{ status: 200 }, { status: 410 }] },
		});
		expect(JSON.stringify(first)).not.toContain("private-cursor");
		expect(await audit.read({ ...input, continue: true }, "second-tenant", read)).toHaveProperty("error");
		expect(await audit.read({ ...input, continue: true }, "first-tenant", read)).toHaveProperty("error");
		expect(requests).toBe(2);
	});
});

it("shows both actors' activity only on verified current or recorded links", async () => {
	const anchor = row("anchor");
	const related = row("related", {
		user: priya,
		time: "2026-12-20T13:56:00Z",
		object_type: pool.kind,
		object_name: pool.name,
		oper_diff: undefined,
	});
	const unrelated = row("other", { user: priya, object_name: "unrelated", time: "2026-12-20T13:59:00Z" });
	const actorActivity = row("same", { object_name: "another-monitor", time: "2026-12-20T14:02:00Z" });
	const result = await new XcshAuditInvestigation().read(
		{ ...scope, ...monitor, mode: "latest" },
		"fixture",
		async (method, path) => {
			if (method === "POST") return response([anchor, related, unrelated, actorActivity]);
			expect(path).toBe("/api/config/namespaces/shop/origin_pools/checkout-pool");
			return {
				status: 200,
				body: {
					metadata: { namespace: "shop", name: pool.name },
					spec: { healthcheck: [{ name: monitor.name, namespace: "shop" }] },
				},
			};
		},
	);
	expect(result).toMatchObject({
		history: {
			nearby: [
				{
					startTime: "2026-12-20T13:45:00Z",
					sameActor: [{ actor: alex, resource: { name: "another-monitor" } }],
					otherActors: [{ actor: priya, resource: pool }],
					relationships: { links: [{ resource: pool, via: monitor, evidence: "current configuration" }] },
				},
			],
		},
	});
});

it("resumes a capped scan without exposing its service cursor", async () => {
	const audit = new XcshAuditInvestigation();
	const input = { ...scope, mode: "activity" as const, pageSize: 1 };
	const requests: unknown[] = [];
	const read = async (_method: string, _path: string, payload?: unknown) => {
		requests.push(payload);
		return response([row(String(requests.length))], 4, "do-not-expose");
	};
	const first = await audit.read(input, "fixture", read);
	expect(first).toMatchObject({ history: { scanned: 3, coverage: "partial", canContinue: true } });
	const last = await audit.read({ ...input, continue: true }, "fixture", read);
	expect(last).toMatchObject({
		history: { scanned: 4, previouslyScanned: 3, coverage: "complete", canContinue: false },
	});
	expect(requests[3]).toEqual({ namespace: "shop", scroll_id: "do-not-expose" });
	expect(JSON.stringify([first, last])).not.toContain("do-not-expose");
});

it("assigns the comparison boundary to the later slice and withholds confidential diff values", async () => {
	const logs = [
		row("safe", { time: "2026-12-20T13:59:00Z", req_body: "private-request", req_headers: ["private-header"] }),
		row("boundary", {
			time: "2026-12-20T14:00:00Z",
			oper_diff: [
				"@@ -1 +1 @@",
				'   "request_headers": {',
				'-    "value": "private-value-before",',
				'+    "value": "private-value-after",',
				"   },",
				'-  "timeout": 5,',
				'+  "timeout": 10,',
			].join("\n"),
		}),
	];
	const audit = new XcshAuditInvestigation();
	const read = async () => response(logs);
	const first = await audit.read(
		{ ...scope, mode: "activity", endTime: "2026-12-20T14:00:00Z", excludeEnd: true },
		"fixture",
		read,
	);
	const second = await audit.read({ ...scope, mode: "activity", startTime: "2026-12-20T14:00:00Z" }, "fixture", read);
	expect(first).toMatchObject({ history: { changes: [{ time: "2026-12-20T13:59:00Z" }] } });
	expect(second).toMatchObject({
		history: {
			changes: [
				{ time: "2026-12-20T14:00:00Z", diff: "partial", fields: [{ field: "timeout", before: "5", after: "10" }] },
			],
		},
	});
	expect(JSON.stringify([first, second])).not.toContain("private-");
});

it("keeps distinct records when XC reuses the message type UUID as messageid", async () => {
	const reused = "00000000-0000-4000-8000-000000000001";
	const first = row(reused, { time: "2026-12-20T13:59:00Z", user: priya });
	const second = row(reused, { time: "2026-12-20T14:00:00Z", user: alex });
	const result = await new XcshAuditInvestigation().read({ ...scope, mode: "activity" }, "fixture", async () =>
		response([first, JSON.stringify(second)]),
	);
	expect(result).toMatchObject({
		history: {
			coverage: "complete",
			scanned: 2,
			changes: [{ actor: alex }, { actor: priya }],
		},
	});
});

it("rejects structured audit windows shorter than the observed XC minimum before dispatch", async () => {
	let dispatched = false;
	const result = await new XcshAuditInvestigation().read(
		{ ...scope, mode: "activity", endTime: "2026-12-20T13:00:09Z" },
		"fixture",
		async () => {
			dispatched = true;
			return response([]);
		},
	);
	expect(result).toEqual({ error: "XC audit queries require a window of at least ten seconds." });
	expect(dispatched).toBe(false);
});
