import { describe, expect, test } from "bun:test";
import { type CorpusSource, type CorpusSources, resolveCorpusSources } from "../../scripts/corpus-sources";

const providerRepo = "f5-sales-demo/terraform-provider-xcsh";
function snapshot(version = "v2.0.0"): CorpusSources {
	const source = (repository: string, tag: string): CorpusSource => ({
		repository,
		tag,
		commit: "a".repeat(40),
		acceptance: "immutable",
		assets: { "fixture.json": { sha256: "b".repeat(64), size_bytes: 1 } },
	});
	return {
		general: source("f5-sales-demo/html-to-markdown", "content-20261201T000000Z"),
		provider: source(providerRepo, version),
		terraform: source(providerRepo, `documentation-${version}`),
		api: source("f5-sales-demo/api-specs-enriched", "v1.0.0"),
	};
}
function release(s: CorpusSource) {
	return {
		tag_name: s.tag,
		draft: false,
		prerelease: false,
		immutable: true,
		assets: Object.entries(s.assets).map(([name, a]) => ({ name, size: a.size_bytes, digest: `sha256:${a.sha256}` })),
	};
}
function requestFor(chosen: CorpusSources, inventories?: (repo: string) => unknown[]) {
	const seen: string[] = [];
	const records = Object.values(chosen);
	const request = async (url: string) => {
		seen.push(url);
		const path = new URL(url).pathname;
		for (const s of records) {
			if (path === `/repos/${s.repository}/releases/tags/${s.tag}`) return Response.json(release(s));
			if (path === `/repos/${s.repository}/commits/${s.tag}`) return Response.json({ sha: s.commit });
		}
		const match = path.match(/^\/repos\/(.+)\/releases$/);
		if (match && inventories) return Response.json(inventories(match[1]!));
		return new Response("missing", { status: 404 });
	};
	return { request, seen };
}
describe("verified corpus snapshot selection", () => {
	test("reproduces recorded sources without querying a newer moving inventory", async () => {
		const chosen = snapshot();
		const { request, seen } = requestFor(chosen, repo => {
			if (repo === providerRepo) return [release(snapshot("v3.0.0").provider)];
			return Object.values(chosen)
				.filter(s => s.repository === repo)
				.map(release);
		});
		await expect(resolveCorpusSources(request, async () => {}, { snapshot: chosen })).resolves.toEqual(chosen);
		expect(seen.every(url => !url.includes("?per_page="))).toBe(true);
	});
	test("an explicitly malformed snapshot never falls through to latest selection", async () => {
		const chosen = snapshot();
		const { request, seen } = requestFor(chosen, repo =>
			Object.values(chosen)
				.filter(s => s.repository === repo)
				.map(release),
		);
		await expect(
			resolveCorpusSources(request, async () => {}, { snapshot: null as unknown as CorpusSources }),
		).rejects.toThrow("Invalid recorded");
		expect(seen).toEqual([]);
	});
	test("rejects changed tagged archive bytes", async () => {
		const chosen = snapshot();
		const { request } = requestFor(chosen);
		const changed = async (url: string) => {
			const result = await request(url);
			if (url.includes("/releases/tags/documentation-")) {
				const data = (await result.json()) as ReturnType<typeof release>;
				data.assets[0].digest = `sha256:${"c".repeat(64)}`;
				return Response.json(data);
			}
			return result;
		};
		await expect(resolveCorpusSources(changed, async () => {}, { snapshot: chosen })).rejects.toThrow("changed");
	});
	test("rejects changed tagged commit identity", async () => {
		const chosen = snapshot();
		const { request } = requestFor(chosen);
		const changed = async (url: string) =>
			url.endsWith("/commits/v2.0.0") ? Response.json({ sha: "c".repeat(40) }) : request(url);
		await expect(resolveCorpusSources(changed, async () => {}, { snapshot: chosen })).rejects.toThrow("changed");
	});
	test("rejects an unpublished recorded release", async () => {
		const chosen = snapshot();
		const { request } = requestFor(chosen);
		const changed = async (url: string) => {
			const result = await request(url);
			if (url.includes("/releases/tags/v2.0.0")) {
				const data = (await result.json()) as ReturnType<typeof release>;
				data.draft = true;
				return Response.json(data);
			}
			return result;
		};
		await expect(resolveCorpusSources(changed, async () => {}, { snapshot: chosen })).rejects.toThrow("unpublished");
	});
	test("rejects loss of required immutable publication", async () => {
		const chosen = snapshot();
		const { request } = requestFor(chosen);
		const changed = async (url: string) => {
			const result = await request(url);
			if (url.includes("/releases/tags/documentation-")) {
				const data = (await result.json()) as ReturnType<typeof release>;
				data.immutable = false;
				return Response.json(data);
			}
			return result;
		};
		await expect(resolveCorpusSources(changed, async () => {}, { snapshot: chosen })).rejects.toThrow("changed");
	});
	test("rejects a provider/documentation mismatch before lookup", async () => {
		const chosen = snapshot();
		chosen.terraform.tag = "documentation-v1.0.0";
		const { request, seen } = requestFor(chosen);
		await expect(resolveCorpusSources(request, async () => {}, { snapshot: chosen })).rejects.toThrow("do not match");
		expect(seen).toEqual([]);
	});
	test("waits for documentation matching the highest provider rather than falling back", async () => {
		const chosen = snapshot();
		let checks = 0;
		const pauses: number[] = [];
		const { request } = requestFor(chosen, repo => {
			if (repo === providerRepo)
				return ++checks === 1 ? [release(chosen.provider)] : [release(chosen.provider), release(chosen.terraform)];
			return Object.values(chosen)
				.filter(s => s.repository === repo)
				.map(release);
		});
		await expect(
			resolveCorpusSources(
				request,
				async ms => {
					pauses.push(ms);
				},
				{ waitForDocumentation: true, maxPublicationChecks: 3 },
			),
		).resolves.toEqual(chosen);
		expect(checks).toBe(2);
		expect(pauses).toHaveLength(1);
	});
	test("reselects the highest provider if it advances during publication waiting", async () => {
		const chosen = snapshot("v3.0.0");
		const older = snapshot();
		let checks = 0;
		const { request } = requestFor(chosen, repo => {
			if (repo === providerRepo) {
				checks++;
				if (checks === 1) return [release(older.provider)];
				if (checks === 2) return [release(chosen.provider), release(older.provider), release(older.terraform)];
				return [
					release(chosen.provider),
					release(chosen.terraform),
					release(older.provider),
					release(older.terraform),
				];
			}
			return Object.values(chosen)
				.filter(s => s.repository === repo)
				.map(release);
		});
		await expect(
			resolveCorpusSources(request, async () => {}, { waitForDocumentation: true, maxPublicationChecks: 3 }),
		).resolves.toEqual(chosen);
		expect(checks).toBe(3);
	});
	test("bounded publication waiting never selects an older complete provider", async () => {
		const chosen = snapshot("v3.0.0");
		const older = snapshot();
		let checks = 0;
		const { request } = requestFor(chosen, repo => {
			if (repo === providerRepo) {
				checks++;
				return [release(chosen.provider), release(older.provider), release(older.terraform)];
			}
			return Object.values(chosen)
				.filter(s => s.repository === repo)
				.map(release);
		});
		await expect(
			resolveCorpusSources(request, async () => {}, { waitForDocumentation: true, maxPublicationChecks: 3 }),
		).rejects.toThrow("latest provider has no matching documentation release");
		expect(checks).toBe(3);
	});
});
