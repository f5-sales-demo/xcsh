import { describe, expect, test } from "bun:test";
import { Settings } from "../src/config/settings";
import { cloudstatusNoticeSections, collectCloudstatus } from "../src/services/cloudstatus/briefing";
import { captureContextExecution, setContextExecutionDelegatedTenant } from "../src/services/context-execution";
import { joinRegionalEdges, parseRegionalEdges, readRegionalEdges } from "../src/services/regional-edges";
import { briefingFromSummary, StatuspageClient } from "../src/services/statuspage/statuspage";

const now = Date.parse("2026-12-25T12:00:00Z");
const component = (id: string, name: string, extra = {}) => ({ id, name, status: "operational", ...extra });
const maintenance = (id: string, status: string, start: string, end: string) => ({
	id,
	name: id,
	status,
	scheduled_for: start,
	scheduled_until: end,
});
const summary = {
	page: { name: "F5" },
	status: { description: "All Systems Operational", indicator: "none" },
	components: [
		component("g1", "Europe PoPs", { group: true, components: ["p2", "p1"] }),
		component("old", "Silverline - Legacy", { group: true, components: ["obsolete"] }),
		component("g2", "Services", { group: true }),
		component("p1", "Frankfurt (fr4), Germany", { group_id: "g1", status: "partial_outage" }),
		component("obsolete", "Legacy Service", { group_id: "old" }),
		component("p2", "Frankfurt (b-fr4), Germany", { group_id: "g1" }),
		component("service", "Portal", { group_id: "g2" }),
	],
	incidents: [
		{ id: "in", name: "Investigating", status: "investigating" },
		{ id: "out", name: "Resolved", status: "resolved" },
	],
	scheduled_maintenances: [
		maintenance("ongoing", "scheduled", "2026-12-24T00:00:00Z", "2026-12-26T00:00:00Z"),
		maintenance("future", "scheduled", "2026-12-26T00:00:00Z", "2026-12-27T00:00:00Z"),
		maintenance("ended", "scheduled", "2026-12-23T00:00:00Z", "2026-12-24T00:00:00Z"),
		maintenance("complete", "completed", "2026-12-24T00:00:00Z", "2026-12-26T00:00:00Z"),
	],
};

describe("native Cloudstatus", () => {
	test("uses one public summary request and keeps source order, live incidents, and current maintenance", async () => {
		const calls: string[] = [];
		const client = new StatuspageClient(undefined, {
			now: () => now,
			fetch: async url => {
				calls.push(String(url));
				return Response.json(summary);
			},
		});
		const data = await client.briefing(false);
		expect(calls).toEqual(["https://www.f5cloudstatus.com/api/v2/summary.json"]);
		expect(data.groups.map(group => [group.name, group.members.map(item => item.id)])).toEqual([
			["Europe PoPs", ["p2", "p1"]],
			["Silverline - Legacy", ["obsolete"]],
			["Services", ["service"]],
		]);
		const f5 = briefingFromSummary(summary, calls[0]!, now, true);
		expect(f5.groups.map(group => group.name)).toEqual(["Europe PoPs", "Services"]);
		expect(f5.incidents.map(item => item.id)).toEqual(["in"]);
		expect(f5.maintenance.map(item => item.id)).toEqual(["ongoing", "future"]);
	});

	test("filters lifecycle-labeled F5 groups and components before component and uptime selection", async () => {
		const retired = {
			...summary,
			components: [
				...summary.components,
				component("zc2nqn005v06", "App Stack", { group_id: "g2", showcase: true }),
				component("appalias", " app stack ", { group_id: "g2" }),
				component("archive", "Archived Service — Retired", { group_id: "g2" }),
				component("active", "Bot Defense", { group_id: "g2", showcase: true }),
				component("support", "App Stack Support", { group_id: "g2" }),
				component("retiredgroup", "Archived Cloud (Deprecated)", { group: true, components: ["orphan"] }),
				component("orphan", "Former Service"),
				component("child", "Former Dashboard", { group_id: "retiredgroup" }),
			],
		};
		const calls: string[] = [];
		const client = new StatuspageClient(undefined, {
			fetch: async input => {
				const url = String(input);
				calls.push(url);
				return url.includes("uptime_showcase")
					? Response.json({ timelines: {}, values: [] })
					: Response.json(retired);
			},
		});
		const f5 = await client.briefing(true);
		expect(f5.groups.map(group => [group.name, group.members.map(member => member.id)])).toEqual([
			["Europe PoPs", ["p2", "p1"]],
			["Services", ["service", "active", "support"]],
		]);
		const generic = await client.briefing(false);
		expect(generic.groups.flatMap(group => group.members.map(member => member.id))).toContain("zc2nqn005v06");
		expect(generic.groups.some(group => group.id === "retiredgroup")).toBe(true);
		await client.uptime(f5.groups);
		await expect(client.uptimeCalendar("zc2nqn005v06", 1)).rejects.toThrow("Invalid F5 uptime calendar selection");
		expect(calls).toEqual([
			client.url("summary.json"),
			client.url("summary.json"),
			`${client.base}/uptime_showcase?components=g2`,
		]);
	});

	test("joins only unique site codes and never exposes unapproved tenant fields", () => {
		const sites = parseRegionalEdges({
			items: [
				{ name: "fr4-fra", coordinates: { latitude: 50, longitude: 8 }, site_state: "ONLINE", private: "hidden" },
				{ name: "b-fr4-fra", coordinates: { latitude: 51, longitude: 8 } },
				{ name: "b-fr4-alt", coordinates: { latitude: 52, longitude: 8 } },
				{ name: "unknown-region", coordinates: { latitude: 1000, longitude: 8 } },
			],
		});
		const report = joinRegionalEdges(briefingFromSummary(summary, "https://example.com", now, true).groups, sites);
		expect(Object.keys(report.matched)).toEqual(["p1"]);
		expect(report.matched.p1).toMatchObject({ name: "fr4-fra", latitude: 50, longitude: 8, state: "ONLINE" });
		expect(JSON.stringify(report)).not.toContain("private");
		expect(report.unmatched.map(site => site.name)).toEqual(["b-fr4-fra", "b-fr4-alt", "unknown-region"]);
	});
});

test("uses only the public source without an authenticated context", async () => {
	const settings = Settings.isolated({
		"bash.environment": { XCSH_API_URL: "https://unused.example", XCSH_API_TOKEN: "synthetic" },
	});
	const snapshot = captureContextExecution(settings);
	expect(readRegionalEdges(snapshot)).toBeUndefined();
	const calls: { url: string; authorization: boolean }[] = [];
	const client = new StatuspageClient(undefined, {
		now: () => now,
		fetch: async (input, init) => {
			calls.push({ url: String(input), authorization: new Headers(init?.headers).has("Authorization") });
			return Response.json(summary);
		},
	});
	const data = await collectCloudstatus(client, "briefing", "", { snapshot, settings });
	expect(data.briefing).toBeDefined();
	expect(data.enrichment).toBeUndefined();
	expect(calls).toEqual([{ url: client.url("summary.json"), authorization: false }]);
});

test("reports public status before tenant metadata and discards a late result after context reactivation", async () => {
	const settings = Settings.isolated({
		"xcsh.contextAuthority": "context",
		"bash.environment": {
			XCSH_API_URL: "https://tenant.example",
			XCSH_API_TOKEN: "synthetic",
			XCSH_CONTEXT_NAME: "demo",
			XCSH_NAMESPACE: "system",
		},
	});
	const snapshot = captureContextExecution(settings);
	const pending = Promise.withResolvers<[{ name: string }]>();
	const publicResult = Promise.withResolvers<boolean>();
	let tenantStarted = false;
	const client = new StatuspageClient(undefined, {
		now: () => now,
		fetch: async () => {
			expect(tenantStarted).toBe(true);
			return Response.json(summary);
		},
	});
	const result = collectCloudstatus(client, "uptime", "", {
		snapshot,
		settings,
		readSites: () => {
			tenantStarted = true;
			return pending.promise;
		},
		onPublic: report => publicResult.resolve(report.enrichmentPending === true && !!report.briefing),
	});
	expect(await publicResult.promise).toBe(true);
	setContextExecutionDelegatedTenant(settings, "https://tenant.example");
	pending.resolve([{ name: "fr4-fra" }]);
	const finished = await result;
	expect(finished.briefing?.status).toBe("All Systems Operational");
	expect(finished.enrichment).toBeUndefined();
	expect(finished.warnings).toEqual(["Regional Edge metadata discarded after context changed."]);

	const failed = await collectCloudstatus(client, "briefing", "", {
		snapshot: captureContextExecution(settings),
		settings,
		readSites: async () => {
			throw Error("tenant unavailable");
		},
	});
	expect(failed.briefing?.status).toBe("All Systems Operational");
	expect(failed.warnings).toEqual(["Regional Edge metadata unavailable for the active context."]);
});

test("scopes outage notices on the native card and keeps the unfiltered slash view", async () => {
	const client = new StatuspageClient(undefined, {
		now: () => now,
		fetch: async () =>
			Response.json({
				...summary,
				incidents: [
					{
						id: "capacity",
						name: "Informational: Capacity expansion",
						status: "monitoring",
						impact: "maintenance",
					},
					{ id: "degradation", name: "Portal degradation", status: "investigating", impact: "minor" },
					{ id: "outage", name: "Frankfurt outage", status: "identified" },
				],
			}),
	});
	const settings = Settings.isolated();
	const snapshot = captureContextExecution(settings);
	const options = { settings, snapshot };
	const focused = await collectCloudstatus(client, "incidents", "", {
		...options,
		incidentQuestion: "Are there any active F5 outages right now?",
	});
	expect(focused.briefing?.incidents.map(notice => notice.id)).toEqual(["outage"]);
	expect(focused.briefing?.maintenance).toEqual([]);
	expect(cloudstatusNoticeSections(focused.briefing!, "incidents", focused.outagesOnly)[0]?.label).toBe(
		"Active Outage Notices",
	);
	const broad = await collectCloudstatus(client, "incidents", "", options);
	expect(broad.briefing?.incidents.map(notice => notice.id)).toEqual(["capacity", "degradation", "outage"]);
});
