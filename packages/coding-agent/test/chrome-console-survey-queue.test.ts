import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	NAMESPACE_DETAIL_TEMPLATE,
	qualifyNamespaceDetail,
	qualifySupportDetail,
	qualifyVirtualSiteDetail,
} from "../src/services/chrome-console/survey-object-bindings";
import {
	openSurvey,
	retryAfterMs,
	SurveyCatalog,
	type SurveyVisit,
	surveyAttempts,
	surveyGap,
	surveySeedTemplates,
} from "../src/services/chrome-console/survey-queue";

const list = "/web/workspaces/example/namespaces/{ns}/items";
const view = `${list}(overlay:object-editor;mode=view;name={name};namespace={ns};objectType=example)`;
const catalog = new SurveyCatalog({
	routes: [
		{ template: list, labels: ["Items"], kinds: ["example"] },
		{ template: view, labels: [], kinds: ["example"] },
	],
	controls: [],
});
const home = "/web/home";
const discovered = "/web/workspaces/example/summary";

test("the queue resumes independently per access mode and retains discoveries for replay", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
	try {
		const identity = { mode: "direct" as const, target: "fixture", baseline: "fixture", fixtureRevision: "fixture" };
		const survey = await openSurvey(root, identity, catalog);
		try {
			await expect(openSurvey(root, identity, catalog)).rejects.toThrow("already in use");
			expect(survey.next()).toEqual({ template: home });
			await survey.record(home, { outcome: "page-rendered" }, [{ template: discovered, path: discovered }]);
		} finally {
			await survey.close();
		}
		await expect(openSurvey(root, { ...identity, mode: "managed_support" }, catalog)).rejects.toThrow("identity");
		const resumed = await openSurvey(root, identity, catalog);
		try {
			expect(resumed.next()).toEqual({ template: list });
			expect(resumed.state.jobs).toContainEqual({ template: discovered, path: discovered });
			expect(resumed.state.results[home]?.outcome).toBe("page-rendered");
		} finally {
			await resumed.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("selects only distinct queued visits in the requested order", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
	try {
		const survey = await openSurvey(
			root,
			{ mode: "direct", target: "fixture", baseline: "fixture", fixtureRevision: "fixture" },
			catalog,
		);
		try {
			await survey.record(home, { outcome: "page-rendered" }, [{ template: discovered, path: discovered }]);
			expect(survey.selectVisits([discovered, list, discovered])).toEqual([
				{ template: discovered, path: discovered },
				{ template: list },
			]);
			expect(survey.selectVisits([list, "/web/workspaces/example/missing"])).toBeUndefined();
			expect(survey.selectVisits([list], true)).toBeUndefined();
			expect(survey.next()).toEqual({ template: list });
		} finally {
			await survey.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("known shapes normalize without concrete identifiers and object views require a compatible fixture", () => {
	const concrete = "/web/workspaces/example/namespaces/private/items";
	const overlay = `${concrete}(overlay:object-editor;mode=view;name=sample;namespace=sample-space;objectType=example)`;
	expect(catalog.normalize(overlay)).toBe(view);
	expect(catalog.plan({ template: view }, "private", {})).toBeUndefined();
	expect(
		catalog.plan({ template: view }, "private", {
			example: { name: "sample", namespace: "sample-space" },
		})?.path,
	).toBe(overlay);
	expect(catalog.plan({ template: list }, "private", {})?.path).toBe(concrete);
	expect(catalog.normalize(`${concrete}/settings`)).toBe(`${list}/settings`);
});

test("rate limits honor retry-after and use bounded exponential delays", () => {
	const now = Date.parse("2026-12-27T00:00:00.000Z");
	expect(retryAfterMs("2", 0, now)).toBe(2000);
	expect(retryAfterMs(new Date(now + 3000).toUTCString(), 0, now)).toBe(3000);
	expect(retryAfterMs("120", 0, now)).toBe(120_000);
	expect(retryAfterMs(undefined, 1, now)).toBe(2000);
	expect(retryAfterMs("invalid", 2, now)).toBe(4000);
});

test("a rate-limited visit recovers without repeating the settled outcome", async () => {
	const attempts: number[] = [];
	const signal = new AbortController().signal;
	const receipt = await surveyAttempts(
		async attempt => {
			attempts.push(attempt);
			return attempt === 0
				? { result: { outcome: "rate-limited" as const, retryAfterMs: 25 } }
				: { result: { outcome: "page-rendered" as const } };
		},
		signal,
		{ deferInconclusive: true },
	);
	expect(attempts).toEqual([0, 1]);
	expect(receipt.result.outcome).toBe("page-rendered");
});

test("defers a first inconclusive visit and still reopens it through the checkpoint", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
	const identity = {
		mode: "direct" as const,
		target: "fixture",
		baseline: "fixture",
		fixtureRevision: "fixture",
		namespace: "default",
	};
	const scoped = new SurveyCatalog(
		{ routes: [{ template: list, labels: [], kinds: ["example"] }], controls: [] },
		"default",
	);
	const signal = new AbortController().signal;
	try {
		const attempts: number[] = [];
		const { result } = await surveyAttempts(
			async attempt => {
				attempts.push(attempt);
				return { result: { outcome: "inconclusive" as const } };
			},
			signal,
			{ deferInconclusive: true },
		);
		expect(attempts).toEqual([0]);
		const initial = await openSurvey(root, identity, scoped);
		try {
			await initial.record(list, result);
		} finally {
			await initial.close();
		}
		const resumed = await openSurvey(root, identity, scoped);
		try {
			expect(resumed.next()).toEqual({ template: list });
			expect(resumed.state.results[list]?.outcome).toBe("inconclusive");
			expect(resumed.state.discoveryComplete).toBeUndefined();
		} finally {
			await resumed.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("retries a known transport gap once within the visit budget", async () => {
	const signal = new AbortController().signal;
	const attemptLog: number[] = [];
	const resolved = await surveyAttempts(
		async attempt => {
			attemptLog.push(attempt);
			return {
				result: { outcome: attempt ? ("page-rendered" as const) : ("inconclusive" as const) },
				transport: !attempt,
			};
		},
		signal,
		{ deferInconclusive: true, retryTransport: receipt => receipt.transport },
	);
	expect(attemptLog).toEqual([0, 1]);
	expect(resolved.result.outcome).toBe("page-rendered");

	attemptLog.length = 0;
	const incomplete = await surveyAttempts(
		async attempt => {
			attemptLog.push(attempt);
			return { result: { outcome: "page-rendered" as const }, transport: true };
		},
		signal,
		{ retryTransport: receipt => receipt.transport },
	);
	expect(attemptLog).toEqual([0, 1]);
	expect(incomplete.transport).toBe(true);
});

test("a discovery pass reopens successful routes and repeats after adding a new route", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
	const identity = { mode: "direct" as const, target: "fixture", baseline: "fixture", fixtureRevision: "fixture" };
	try {
		const survey = await openSurvey(root, identity, new SurveyCatalog({ routes: [], controls: [] }));
		try {
			await survey.record(home, { outcome: "policy-blocked" });
			expect(survey.next()).toEqual({ template: home });
			await survey.record(home, { outcome: "page-rendered" });
			expect(survey.next()).toEqual({ template: home, scan: true });
			await survey.record(home, { outcome: "page-rendered" }, [{ template: discovered }], true);
			expect(survey.next()).toEqual({ template: discovered });
			await survey.record(discovered, { outcome: "page-rendered" });
			for (const template of [home, discovered]) {
				expect(survey.next()).toEqual({ template, scan: true });
				await survey.record(template, { outcome: "page-rendered" }, [], true);
			}
			expect(survey.state.discoveryComplete).toBe(true);
			expect(survey.next()).toBeUndefined();
		} finally {
			await survey.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("response checkpoints continue after Home and revisit fixture gaps linked by a response", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
	const identity = {
		mode: "direct" as const,
		target: "fixture",
		baseline: "fixture",
		fixtureRevision: "fixture",
		responseAudit: true as const,
	};
	try {
		const survey = await openSurvey(root, identity, catalog);
		try {
			expect(survey.next()).toEqual({ template: home });
			await survey.record(home, { outcome: "response-inspected" });
			expect(survey.next()).toEqual({ template: list });
			await survey.record(list, { outcome: "response-inspected" });
			await survey.record(view, { outcome: "fixture-unavailable" });
			expect(survey.next()).toBeUndefined();
			const path =
				"/web/workspaces/example/namespaces/default/items(overlay:object-editor;mode=view;name=sample;namespace=default;objectType=example)";
			await survey.record(list, { outcome: "response-inspected" }, [{ template: view, path }]);
			expect(survey.next()).toEqual({ template: view, path });
			await survey.record(view, { outcome: "response-inspected" });
			expect(survey.next()).toBeUndefined();
		} finally {
			await survey.close();
		}
		const { responseAudit: _, ...browserIdentity } = identity;
		await expect(openSurvey(root, browserIdentity, catalog)).rejects.toThrow("identity");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("legacy browser observations and unfinished coverage cannot complete a discovery pass", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
	const identity = { mode: "direct" as const, target: "fixture", baseline: "fixture", fixtureRevision: "fixture" };
	const homeOnly = new SurveyCatalog({ routes: [], controls: [] });
	try {
		await writeFile(
			join(root, "checkpoint.json"),
			JSON.stringify({
				version: 1,
				identity,
				jobs: [{ template: home }],
				results: { [home]: { outcome: "page-rendered", replay: "page-rendered" } },
				discoveryComplete: true,
			}),
			{ mode: 0o600 },
		);
		const survey = await openSurvey(root, identity, homeOnly);
		try {
			expect(survey.state.legacyResults?.[home]?.replay).toBe("page-rendered");
			expect(survey.state.discoveryComplete).toBeUndefined();
			expect(survey.next()).toEqual({ template: home });
			await survey.record(home, {
				outcome: "page-rendered",
				coverage: { interactions: "pending", responses: "gap" },
			});
			expect(survey.next()).toEqual({ template: home });
			const attempt = new Set([home]);
			expect(survey.next(attempt)).toEqual({ template: home, scan: true });
			await survey.record(
				home,
				{ outcome: "page-rendered", coverage: { interactions: "complete", responses: "gap" } },
				[],
				true,
			);
			expect(survey.next(new Set([home, `scan:${home}`]))).toBeUndefined();
			expect(survey.state.discoveryComplete).toBeUndefined();
			expect(survey.state.scan?.unfinished).toEqual([home]);
			expect(survey.next()).toEqual({ template: home });
			await survey.record(home, {
				outcome: "page-rendered",
				coverage: { interactions: "pending", responses: "gap" },
			});
			expect(survey.state.stalled).toBe(true);
			expect(survey.state.scan?.templates).toEqual([home]);
		} finally {
			await survey.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test.each([
	{ outcome: "subject-unconfirmed", replay: "subject-unconfirmed" },
	{ outcome: "subject-verified", replay: "subject-unconfirmed" },
	{ outcome: "subject-verified", replay: "subject-verified", replayConflict: true },
] as const)(
	"retries unresolved object evidence even when a prior checkpoint marked discovery complete (%o)",
	async gap => {
		const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
		const identity = {
			mode: "direct" as const,
			target: "fixture",
			baseline: "fixture",
			fixtureRevision: "fixture",
			namespace: "default",
		};
		const namespaceCatalog = new SurveyCatalog(
			{ routes: [{ template: view, labels: [], kinds: ["example"] }], controls: [] },
			"default",
		);
		try {
			await writeFile(
				join(root, "checkpoint.json"),
				JSON.stringify({
					version: 2,
					identity,
					jobs: [{ template: view }],
					results: { [view]: gap },
					progress: {},
					scanProgress: {},
					discoveryComplete: true,
				}),
				{ mode: 0o600 },
			);
			const survey = await openSurvey(root, identity, namespaceCatalog);
			try {
				expect(survey.state.discoveryComplete).toBeUndefined();
				expect(survey.next()).toEqual({ template: view });
				await survey.record(view, { outcome: "subject-verified", replay: "subject-verified" });
				const scan = survey.next();
				if (scan) {
					expect(scan).toEqual({ template: view, scan: true });
					await survey.record(view, { outcome: "subject-verified" }, [], true);
				}
				expect(survey.state.discoveryComplete).toBe(true);
				expect(survey.next()).toBeUndefined();
			} finally {
				await survey.close();
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

test("one-route batches drain every retry and discovery even when results stay unchanged", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
	const identity = { mode: "direct" as const, target: "fixture", baseline: "fixture", fixtureRevision: "fixture" };
	const gaps = Array.from({ length: 15 }, (_, i) => `/web/workspaces/gap-${i}`);
	const fixture = new SurveyCatalog({
		routes: [...gaps, list].map(template => ({ template, labels: [], kinds: [] })),
		controls: [],
	});
	try {
		const seed = await openSurvey(root, identity, fixture);
		try {
			await seed.record(home, { outcome: "page-rendered" });
			for (const route of gaps) await seed.record(route, { outcome: "inconclusive" });
			await seed.record(list, { outcome: "page-rendered" });
		} finally {
			await seed.close();
		}
		const expected: SurveyVisit[] = [
			{ template: gaps[0]! },
			{ template: home, scan: true },
			{ template: gaps[1]! },
			{ template: list, scan: true },
			...gaps.slice(2).map(template => ({ template })),
		];
		for (const job of expected) {
			const batch = await openSurvey(root, identity, fixture);
			try {
				expect(batch.next()).toEqual(job);
				await batch.record(job.template, { outcome: job.scan ? "page-rendered" : "inconclusive" }, [], job.scan);
			} finally {
				await batch.close();
			}
		}
		const completed = await openSurvey(root, identity, fixture);
		try {
			expect(completed.next()).toBeUndefined();
			expect(completed.state.stalled).toBe(true);
			expect(completed.state.discoveryComplete).toBeUndefined();
			expect(completed.state.results[list]?.rescan).toBe("page-rendered");
			expect(completed.state.results[gaps.at(-1)!]?.outcome).toBe("inconclusive");
		} finally {
			await completed.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a limited discovery visit preserves its turn and resumes partial interaction progress", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
	const identity = {
		mode: "managed_support" as const,
		target: "fixture",
		baseline: "fixture",
		fixtureRevision: "fixture",
	};
	const fixture = new SurveyCatalog({ routes: [], controls: [] });
	try {
		const survey = await openSurvey(root, identity, fixture);
		try {
			await survey.record(home, { outcome: "page-rendered" });
			const visit = survey.next()!;
			expect(visit).toEqual({ template: home, scan: true });
			await survey.record(home, { outcome: "rate-limited", retryAt: Date.now() - 5000 }, [], true);
			expect(survey.next()).toEqual(visit);
			await survey.saveProgress(visit, { pending: [], done: ["fixture-control"], controls: [] }, []);
			await survey.record(
				home,
				{
					outcome: "page-rendered",
					coverage: { interactions: "pending", responses: "gap" },
				},
				[],
				true,
			);
			expect(survey.state.stalled).toBeUndefined();
			expect(survey.next()).toEqual(visit);
			await survey.record(home, { outcome: "page-rendered" }, [], true);
			expect(survey.state.discoveryComplete).toBe(true);
			expect(survey.state.scanProgress[home]).toBeUndefined();
		} finally {
			await survey.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an explicit rescan can close a deferred discovery without consuming a retry", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
	const identity = { mode: "direct" as const, target: "fixture", baseline: "fixture", fixtureRevision: "fixture" };
	const fixture = new SurveyCatalog({
		routes: [list].map(template => ({ template, labels: [], kinds: [] })),
		controls: [],
	});
	try {
		const survey = await openSurvey(root, identity, fixture);
		try {
			await survey.record(home, { outcome: "page-rendered" });
			await survey.record(list, { outcome: "inconclusive" });
			expect(survey.next(new Set([list]))).toEqual({ template: home, scan: true });
			await survey.record(home, { outcome: "inconclusive" }, [], true);
			expect(survey.pendingDiscovery(home)).toEqual({ template: home, scan: true });
			await survey.record(home, { outcome: "page-rendered" }, [], true);
			expect(survey.pendingDiscovery(home)).toBeUndefined();
			expect(survey.state.scan?.unfinished).toEqual([]);
			expect(survey.next()).toEqual({ template: list });
			expect(survey.state.results[home]?.rescan).toBe("page-rendered");
		} finally {
			await survey.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("scoped seeds separate fixed pages from parameterized routes and bind view fixtures", () => {
	const routes = [...catalog.routes.values(), { template: discovered, labels: [], kinds: [] }];
	const extra = `${list}/summary`;
	const tenant = new SurveyCatalog({ routes, controls: [] }, null, [extra]);
	const namespace = new SurveyCatalog({ routes, controls: [] }, "example", [extra, extra]);
	expect(tenant.seeds()).toEqual([{ template: home }, { template: discovered }]);
	expect(namespace.seeds()).toEqual([{ template: list }, { template: view }, { template: extra }]);
	expect(namespace.inScope({ template: extra, path: extra.replace("{ns}", "other") })).toBe(false);
	expect(
		namespace.plan({ template: view }, "example", { example: { namespace: "other", name: "fixture" } }),
	).toBeUndefined();
	expect(
		namespace.plan({ template: view }, "example", { "example:example": { namespace: "example", name: "fixture" } })
			?.subject,
	).toEqual({
		namespace: "example",
		name: "fixture",
		kind: "example",
	});
	expect(surveySeedTemplates([extra, extra])).toEqual([extra]);
	for (const blocked of [
		"/web/new/items",
		"/web/home?redirect=1",
		"/web/workspaces/unknown/{target}",
		"https://example.com/web/home",
	]) {
		expect(() => surveySeedTemplates([blocked])).toThrow("read-only");
	}
});

test("a namespace checkpoint resumes without Home and rejects either direction of an identity change", async () => {
	const root = await mkdtemp(join(tmpdir(), "xcsh-survey-fixture-"));
	const legacy = { mode: "direct" as const, target: "fixture", baseline: "fixture", fixtureRevision: "fixture" };
	const identity = { ...legacy, namespace: "example", seedRevision: "first" };
	const scoped = new SurveyCatalog({ routes: [catalog.routes.get(list)!], controls: [] }, "example");
	try {
		const first = await openSurvey(root, identity, scoped);
		try {
			expect(first.next()).toEqual({ template: list });
			await first.record(list, { outcome: "page-rendered" }, [
				{ template: discovered },
				{ template: `${list}/summary`, path: `${list.replace("{ns}", "other")}/summary` },
			]);
		} finally {
			await first.close();
		}
		await expect(openSurvey(root, legacy, catalog)).rejects.toThrow("identity");
		await expect(openSurvey(root, { ...identity, namespace: "other" }, scoped)).rejects.toThrow("identity");
		await expect(openSurvey(root, { ...identity, seedRevision: "second" }, scoped)).rejects.toThrow("identity");
		const resumed = await openSurvey(root, identity, scoped);
		try {
			expect(resumed.state.jobs).toEqual([{ template: list }]);
			expect(resumed.next()).toEqual({ template: list, scan: true });
			await resumed.record(list, { outcome: "page-rendered" }, [], true);
			expect(resumed.state.discoveryComplete).toBe(true);
		} finally {
			await resumed.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("namespace detail binds a name only after an exact tenant-scoped detail read", async () => {
	const signal = new AbortController().signal;
	const names = new Set(["example", "default"]);
	const requested: string[] = [];
	const result = await qualifyNamespaceDetail(
		{
			async readNamespace(name, actualSignal, tenantId) {
				expect(actualSignal).toBe(signal);
				expect(tenantId).toBe("tenant-verified");
				requested.push(name);
				if (name === "default") return;
				return { metadata: { name }, description: "", spec: {}, uid: undefined };
			},
		},
		names,
		"tenant-verified",
		signal,
	);
	expect(requested).toEqual(["default", "example"]);
	expect(result.outcome).toBe("verified");
	if (result.outcome !== "verified") return;
	const catalogue = new SurveyCatalog(
		{ routes: [{ template: NAMESPACE_DETAIL_TEMPLATE, kinds: [], labels: [], object_view: true }], controls: [] },
		null,
	);
	expect(catalogue.plan({ template: NAMESPACE_DETAIL_TEMPLATE }, undefined, {})).toBeUndefined();
	expect(
		catalogue.plan({ template: NAMESPACE_DETAIL_TEMPLATE }, undefined, {
			[NAMESPACE_DETAIL_TEMPLATE]: result.fixture,
		}),
	).toEqual({
		path: NAMESPACE_DETAIL_TEMPLATE.replace("{name}", "example"),
		subject: { name: "example", namespace: "example", kind: "namespace" },
	});
	expect(
		await qualifyNamespaceDetail(
			{
				async readNamespace() {
					return { metadata: { name: "other" }, description: "", spec: {}, uid: undefined };
				},
			},
			names,
			"tenant-verified",
			signal,
		),
	).toEqual({ outcome: "unverified" });
});

test("a default Virtual Sites view uses only a verified same-tenant inherited object", async () => {
	const signal = new AbortController().signal;
	const detailReads: string[][] = [];
	const response = {
		status: 200,
		body: {
			items: [
				{ name: "foreign", namespace: "shared", tenant: "different" },
				{ name: "missing-owner", namespace: "shared" },
				{ name: "verified-site", namespace: "shared", tenant: "tenant-id" },
			],
		},
	};
	const qualified = await qualifyVirtualSiteDetail(
		{
			async readConsoleInventory(_route, namespace) {
				expect(namespace).toBe("default");
				return response;
			},
			async readTenantVirtualSite(namespace, name) {
				detailReads.push([namespace, name]);
				return {
					status: 200,
					body: { metadata: { name, namespace }, spec: {}, system_metadata: { tenant: "tenant-id" } },
				};
			},
		},
		"managed_support",
		new Set(["default", "shared"]),
		"tenant",
		"tenant-id",
		signal,
	);
	expect(detailReads).toEqual([["shared", "verified-site"]]);
	expect(qualified).toEqual({ outcome: "verified", fixture: { name: "verified-site", namespace: "shared" } });
	if (qualified.outcome !== "verified") return;
	const template = "/web/workspaces/distributed-apps/namespaces/default/applications/virtual_sites/{name}/config_map";
	const other = template.replace("virtual_sites", "unrelated");
	const catalogue = new SurveyCatalog({ routes: [], controls: [] }, null);
	expect(catalogue.plan({ template: other }, undefined, { [other]: qualified.fixture })).toBeUndefined();
	expect(catalogue.plan({ template }, undefined, { [template]: qualified.fixture })).toEqual({
		path: template.replace("{name}", "verified-site"),
		subject: { namespace: "shared", name: "verified-site", kind: "virtual_site" },
	});
});

test.each(["direct", "managed_support"] as const)(
	"support fixture qualifies the provider ID from the matching tenant (%s)",
	async mode => {
		const calls: string[] = [];
		const signal = new AbortController().signal;
		const qualified = await qualifySupportDetail(
			{
				async readSupport(path) {
					calls.push(path);
					if (path.includes("?")) {
						return {
							status: 200,
							body: {
								items: [
									{ tenant: "other", name: "foreign-object", get_spec: { tp_id: "CASE-66" } },
									{ name: "unknown-owner", get_spec: { tp_id: "CASE-77" } },
									{ tenant: "tenant-id", name: "local-object", get_spec: { tp_id: "CASE-123" } },
								],
							},
						};
					}
					return {
						status: 200,
						body: { metadata: { name: "local-object", tenant: "tenant-id" }, spec: { tp_id: "CASE-123" } },
					};
				},
			},
			mode,
			"tenant",
			"tenant-id",
			signal,
		);
		const base = "/api/web/namespaces/system";
		expect(calls).toEqual([
			base +
				(mode === "direct" ? "/admin/customer_supports" : "/managed_client/customer_supports") +
				"?report_fields=spec",
			base + (mode === "direct" ? "/customer_supports" : "/managed_client/customer_supports") + "/CASE-123",
		]);
		expect(qualified).toEqual({ outcome: "verified", fixture: { name: "CASE-123", namespace: "system" } });
	},
);

test("a missing binding remains open until inventory or browser evidence establishes the boundary", () => {
	expect(surveyGap({ outcome: "fixture-unavailable" })).toBe(true);
	expect(surveyGap({ outcome: "fixture-unavailable", fixtureCheck: { kind: "example", outcome: "empty" } })).toBe(
		false,
	);
	expect(
		surveyGap({ outcome: "fixture-unavailable", coverage: { interactions: "complete", responses: "complete" } }),
	).toBe(false);
	const scoped = new SurveyCatalog({ routes: [], controls: [] }, "fixture-scope");
	expect(scoped.fixtureNamespace(view)).toBe("fixture-scope");
	expect(scoped.fixtureNamespace(view.replace("namespace={ns};", "namespace=system;"))).toBe("system");
	expect(scoped.fixtureNamespace(list.replace("{ns}", "shared"))).toBe("shared");
});

test("binds scoped Virtual Site detail and supported subviews to an owned fixture", () => {
	const catalogue = new SurveyCatalog({ routes: [], controls: [] }, "scope");
	const base = "/web/workspaces/distributed-apps/namespaces/{ns}/applications/virtual_sites";
	const detail = base + "/{name}";
	const drawer = base + "(overlay:object-editor;mode=view;name={name};namespace={ns};objectType=virtual_site)";
	const fixture = { name: "local", namespace: "scope" };
	for (const template of [detail, detail + "/config_map", detail + "/site_map", drawer]) {
		expect(catalogue.fixtureKind(template)).toBe("virtual_site");
		expect(catalogue.fixtureNamespace(template)).toBe("scope");
		expect(catalogue.plan({ template }, "scope", { "scope:virtual_site": fixture })?.subject).toEqual({
			...fixture,
			kind: "virtual_site",
		});
		expect(
			catalogue.plan({ template }, "scope", { virtual_site: { ...fixture, namespace: "shared" } }),
		).toBeUndefined();
	}
	expect(catalogue.fixtureKind(detail + "/unsupported")).toBeUndefined();
});

test("binds catalogue Security Monitoring routes with an explicit HTTP load balancer path", () => {
	const tail = "ves-io-http-loadbalancer-{name}/security_monitoring";
	const bases = [
		"/web/workspaces/distributed-apps/namespaces/{ns}/load_balancers/http",
		"/web/workspaces/multi-cloud-app-connect/namespaces/{ns}/overview/applications/http",
		"/web/workspaces/web-app-and-api-protection/namespaces/{ns}/overview/security/http",
	];
	const routes = bases.flatMap(base =>
		[
			"alerts",
			"app_firewall",
			"bot_defense",
			"ddos",
			"endpoints",
			"malicious_users",
			"request",
			"security_analytics",
			"security_analytics/events",
			"security_analytics/incidents",
		].map(view => `${base}/${tail}/${view}`),
	);
	const unrelated = `/web/workspaces/unrelated/namespaces/{ns}/overview/security/http/${tail}/alerts`;
	const catalogue = new SurveyCatalog(
		{
			routes: [...routes, unrelated].map(template => ({ template, labels: [], kinds: [] })),
			controls: [],
		},
		"fixture",
	);
	const fixture = { namespace: "fixture", name: "fixture-lb" };
	for (const template of routes) {
		expect(catalogue.plan({ template }, "fixture", { "fixture:http_loadbalancer": fixture })).toEqual({
			path: template.replace("{ns}", fixture.namespace).replace("{name}", fixture.name),
			subject: { ...fixture, kind: "http_loadbalancer" },
		});
	}
	expect(catalogue.plan({ template: unrelated }, "fixture", { "fixture:http_loadbalancer": fixture })).toBeUndefined();
});
