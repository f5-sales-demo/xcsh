import { expect, test } from "bun:test";
import { Settings } from "../src/config/settings";
import {
	cloudstatusLocationAnswer,
	collectCloudstatusLocations,
	publicLocationEvidenceOnly,
} from "../src/services/cloudstatus/location";
import { captureContextExecution, setContextExecutionDelegatedTenant } from "../src/services/context-execution";
import type { RegionalEdge } from "../src/services/regional-edges";

const canada = [
	{ id: "toronto", name: "Toronto, Canada" },
	{ id: "montreal", name: "Montréal, Canada" },
];
const publicReport = {
	status: "complete",
	facts: {
		location_records: canada.map(component => ({
			component,
			coordinate_evidence: { latitude: 40, longitude: -70, precision: "metro" },
			direct_metro_facilities: [{ id: 9999, name: "Registry sample facility" }],
		})),
	},
};
const settings = Settings.isolated({
	"xcsh.contextAuthority": "context",
	"bash.environment": {
		XCSH_API_URL: "https://tenant.example",
		XCSH_API_TOKEN: "synthetic",
		XCSH_CONTEXT_NAME: "demo",
		XCSH_NAMESPACE: "system",
	},
});
const inventory: RegionalEdge[] = [
	{ name: "tr2-tor", latitude: 43.12, longitude: -79.34, state: "ONLINE" },
	{ name: "mtl7-mon", latitude: 45.12, longitude: -73.34 },
	{ name: "sif-che", latitude: 13.12, longitude: 80.12 },
];

test("uses the active API coordinates for matched Canada PoPs and retains distinct public evidence", async () => {
	const result = await collectCloudstatusLocations("locations", "Canada", {
		settings,
		snapshot: captureContextExecution(settings),
		collectPublic: async () => publicReport,
		readSites: async () => inventory,
	});
	expect(result.authenticated_inventory).toEqual({
		source: "F5 Distributed Cloud Regional Edge inventory API (active context)",
		sites: [
			{ component_id: "toronto", name: "Toronto, Canada", site_code: "tr2-tor", latitude: 43.12, longitude: -79.34 },
			{
				component_id: "montreal",
				name: "Montréal, Canada",
				site_code: "mtl7-mon",
				latitude: 45.12,
				longitude: -73.34,
			},
		],
	});
	expect(result.facts).toEqual(publicReport.facts);
	expect(cloudstatusLocationAnswer(result)).toContain("| Toronto, Canada | tr2-tor | 43.12 | -79.34 |");
	expect(cloudstatusLocationAnswer(result)).toContain("| Montréal, Canada | mtl7-mon | 45.12 | -73.34 |");
	expect(cloudstatusLocationAnswer(result)).toContain("F5 public status feed");
	expect(cloudstatusLocationAnswer(result)).toContain(
		"[Registry sample facility](https://www.peeringdb.com/fac/9999)",
	);
	expect(cloudstatusLocationAnswer(publicReport)).toBeUndefined();

	expect(JSON.stringify(result)).not.toContain("tenant.example");
	expect(JSON.stringify(result)).not.toContain("ONLINE");
});

test("enriches singular location lookups and omits ambiguous or incomplete site matches", async () => {
	const report = { status: "complete", facts: { edge_components: [canada[0]] } };
	const result = await collectCloudstatusLocations("location", "Toronto", {
		settings,
		snapshot: captureContextExecution(settings),
		collectPublic: async () => report,
		readSites: async () => inventory,
	});
	expect(result.authenticated_inventory?.sites.map(site => site.site_code)).toEqual(["tr2-tor"]);
	const ambiguous = await collectCloudstatusLocations("location", "Toronto", {
		settings,
		snapshot: captureContextExecution(settings),
		collectPublic: async () => report,
		readSites: async () => [...inventory, { name: "tr2-tor", latitude: 43, longitude: -79 }],
	});
	expect(ambiguous).toEqual(report);
	const missing = await collectCloudstatusLocations("location", "Toronto", {
		settings,
		snapshot: captureContextExecution(settings),
		collectPublic: async () => report,
		readSites: async () => [{ name: "tr2-tor", latitude: 43 }],
	});
	expect(missing).toEqual(report);
});

test("uses only public evidence when explicitly requested or when the session is unauthenticated", async () => {
	expect(
		publicLocationEvidenceOnly("Where are the F5 Regional Edges in Canada? Give the public evidence without a map."),
	).toBe(false);
	expect(publicLocationEvidenceOnly("Use only public sources for the Canadian Regional Edges.")).toBe(true);
	expect(publicLocationEvidenceOnly("Show locations without using the tenant API.")).toBe(true);
	const unauthenticated = Settings.isolated({});
	for (const [profile, publicOnly] of [
		[settings, true],
		[unauthenticated, false],
	] as const) {
		const result = await collectCloudstatusLocations("locations", "Canada", {
			settings: profile,
			snapshot: captureContextExecution(profile),
			publicOnly,
			collectPublic: async () => publicReport,
			readSites: () => {
				throw new Error("the inventory must not be read");
			},
		});
		expect(result).toEqual(publicReport);
	}
});

test("retains the public report when inventory fails or the context is reactivated", async () => {
	const failed = await collectCloudstatusLocations("locations", "Canada", {
		settings,
		snapshot: captureContextExecution(settings),
		collectPublic: async () => publicReport,
		readSites: async () => {
			throw new Error("unavailable");
		},
	});
	expect(failed).toEqual(publicReport);

	const pending = Promise.withResolvers<RegionalEdge[]>();
	let privateSignal: AbortSignal | undefined;
	const result = collectCloudstatusLocations("locations", "Canada", {
		settings,
		snapshot: captureContextExecution(settings),
		collectPublic: async () => publicReport,
		readSites: (_, signal) => {
			privateSignal = signal;
			return pending.promise;
		},
	});
	setContextExecutionDelegatedTenant(settings, "https://tenant.example");
	expect(privateSignal?.aborted).toBe(true);
	pending.resolve(inventory);
	expect(await result).toEqual(publicReport);
});
