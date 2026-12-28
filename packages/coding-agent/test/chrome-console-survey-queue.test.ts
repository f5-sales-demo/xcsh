import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSurvey, retryAfterMs, SurveyCatalog, surveyAttempts } from "../src/services/chrome-console/survey-queue";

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
	const receipt = await surveyAttempts(async attempt => {
		attempts.push(attempt);
		return attempt === 0
			? { result: { outcome: "rate-limited" as const, retryAfterMs: 25 } }
			: { result: { outcome: "page-rendered" as const } };
	}, signal);
	expect(attempts).toEqual([0, 1]);
	expect(receipt.result.outcome).toBe("page-rendered");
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
			expect(survey.state.scan?.templates).toEqual([home]);
		} finally {
			await survey.close();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
