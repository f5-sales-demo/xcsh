import { readFile } from "node:fs/promises";
import path from "node:path";
import { PUBLIC_CITATION_SOURCES } from "../src/internal-urls/public-citation-destinations.generated";
import { fetchTerraformSnapshot } from "./terraform-snapshot-download";

export interface CorpusSource {
	enrichment?: CorpusSource;
	repository: string;
	tag: string;
	commit: string;
	acceptance: "immutable" | "verified-bytes-mutable";
	assets: Record<string, { sha256: string; size_bytes: number }>;
}
export interface CorpusSources {
	general: CorpusSource;
	terraform: CorpusSource;
	provider: CorpusSource;
	api: CorpusSource;
}
interface Release {
	tag_name: string;
	draft: boolean;
	prerelease: boolean;
	immutable: boolean;
	assets: Array<{ name: string; size: number; digest: string }>;
}
type Fetch = (url: string, options?: RequestInit) => Promise<Response>;
export interface CorpusSelectionOptions {
	snapshot?: CorpusSources;
	waitForDocumentation?: boolean;
	maxPublicationChecks?: number;
}
const repositories = {
	general: "f5-sales-demo/html-to-markdown",
	provider: "f5-sales-demo/terraform-provider-xcsh",
	api: "f5-sales-demo/api-specs-enriched",
};
const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
function compareVersions(a: Release, b: Release): number {
	const left = a.tag_name.slice(1).split(".").map(Number);
	const right = b.tag_name.slice(1).split(".").map(Number);
	for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
	return 0;
}
export async function resolveCorpusSources(
	request: Fetch = fetch,
	pause: (ms: number) => Promise<void> = ms => Bun.sleep(ms),
	options: CorpusSelectionOptions = {},
): Promise<CorpusSources> {
	const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
	const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
	if (token) headers.Authorization = `Bearer ${token}`;
	async function json(url: string): Promise<unknown> {
		const response = await fetchTerraformSnapshot(url, { headers }, { fetch: request, sleep: pause });
		if (!response.ok) throw new Error(`corpus discovery failed: ${url}: HTTP ${response.status}`);
		return response.json();
	}
	async function inventory(repository: string): Promise<Release[]> {
		const releases: Release[] = [];
		for (let page = 1; page <= 100; page++) {
			const rows = await json(`https://api.github.com/repos/${repository}/releases?per_page=100&page=${page}`);
			if (!Array.isArray(rows)) throw new Error("corpus discovery returned an invalid inventory");
			for (const row of rows) {
				if (
					!row ||
					typeof row.tag_name !== "string" ||
					typeof row.draft !== "boolean" ||
					typeof row.prerelease !== "boolean"
				)
					throw new Error("corpus discovery returned an invalid release");
				if (!row.draft && !row.prerelease) releases.push(row as Release);
			}
			if (rows.length < 100) return releases;
		}
		throw new Error("corpus discovery pagination exceeded limit");
	}
	async function source(repository: string, release: Release | undefined): Promise<CorpusSource> {
		if (release && (typeof release.tag_name !== "string" || release.draft !== false || release.prerelease !== false))
			throw new Error("corpus discovery returned an unpublished or invalid release");
		if (!release) throw new Error(`corpus discovery found no eligible release: ${repository}`);
		const assets: CorpusSource["assets"] = {};
		if (!Array.isArray(release.assets) || !release.assets.length) throw new Error("corpus discovery has no assets");
		for (const asset of release.assets) {
			if (
				!/^[A-Za-z0-9_.-]+$/.test(asset.name) ||
				Object.hasOwn(assets, asset.name) ||
				["__proto__", "constructor", "prototype", ".", ".."].includes(asset.name) ||
				!Number.isSafeInteger(asset.size) ||
				asset.size < 0 ||
				!/^sha256:[a-f0-9]{64}$/.test(asset.digest)
			)
				throw new Error("corpus discovery has invalid or duplicate asset identity");
			assets[asset.name] = { sha256: asset.digest.slice(7), size_bytes: asset.size };
		}
		const commit = (await json(
			`https://api.github.com/repos/${repository}/commits/${encodeURIComponent(release.tag_name)}`,
		)) as { sha?: string };
		if (!commit.sha || !/^[a-f0-9]{40}$/.test(commit.sha))
			throw new Error("corpus discovery has invalid source commit");
		return {
			repository,
			tag: release.tag_name,
			commit: commit.sha,
			acceptance: release.immutable ? "immutable" : "verified-bytes-mutable",
			assets: Object.fromEntries(Object.entries(assets).sort(([a], [b]) => a.localeCompare(b))),
		};
	}
	if (Object.hasOwn(options, "snapshot")) {
		if (!options.snapshot || typeof options.snapshot !== "object" || Array.isArray(options.snapshot))
			throw new Error("Invalid recorded corpus snapshot");
		if (options.waitForDocumentation) throw new Error("Snapshot verification cannot select latest sources");
		const pinned = options.snapshot;
		const expectedRepositories = {
			general: repositories.general,
			provider: repositories.provider,
			terraform: repositories.provider,
			api: repositories.api,
		};
		for (const family of ["general", "provider", "terraform", "api"] as const) {
			const item = pinned[family];
			if (!item || item.repository !== expectedRepositories[family] || typeof item.tag !== "string")
				throw new Error("Invalid recorded corpus source identity");
			if (family !== "general" && item.acceptance !== "immutable")
				throw new Error("Recorded provider, documentation and API sources must be immutable");
		}
		if (
			!/^content-\d{8}T\d{6}Z$/.test(pinned.general.tag) ||
			!stable.test(pinned.provider.tag) ||
			!stable.test(pinned.api.tag) ||
			pinned.terraform.tag !== `documentation-${pinned.provider.tag}`
		)
			throw new Error("Recorded corpus source families do not match");
		async function recorded(item: CorpusSource): Promise<CorpusSource> {
			const release = (await json(
				`https://api.github.com/repos/${item.repository}/releases/tags/${encodeURIComponent(item.tag)}`,
			)) as Release;
			if (!release || release.tag_name !== item.tag) throw new Error("Recorded corpus release tag changed");
			return source(item.repository, release);
		}
		const general = await recorded(pinned.general);
		if (pinned.general.enrichment) {
			if (
				pinned.general.enrichment.repository !== repositories.general ||
				pinned.general.enrichment.tag !== pinned.general.tag.replace(/^content-/, "enrichment-")
			)
				throw new Error("Recorded enrichment source does not match content");
			general.enrichment = await recorded(pinned.general.enrichment);
		}
		const verified: CorpusSources = {
			general,
			provider: await recorded(pinned.provider),
			terraform: await recorded(pinned.terraform),
			api: await recorded(pinned.api),
		};
		if (canonical(pinned) !== canonical(verified))
			throw new Error("Recorded corpus release bytes or identity changed");
		return verified;
	}
	const generalInventory = await inventory(repositories.general);
	const general = generalInventory
		.filter(r => /^content-\d{8}T\d{6}Z$/.test(r.tag_name))
		.sort((a, b) => a.tag_name.localeCompare(b.tag_name))
		.at(-1);
	let providers = await inventory(repositories.provider);
	let provider = providers
		.filter(r => stable.test(r.tag_name))
		.sort(compareVersions)
		.at(-1);
	let documentation = providers.find(r => r.tag_name === `documentation-${provider?.tag_name}`);
	if (!documentation && options.waitForDocumentation) {
		const checks = options.maxPublicationChecks ?? 18;
		if (!Number.isInteger(checks) || checks < 1 || checks > 60)
			throw new Error("Invalid documentation publication check limit");
		for (let check = 1; !documentation && check < checks; check++) {
			await pause(10_000);
			providers = await inventory(repositories.provider);
			provider = providers
				.filter(r => stable.test(r.tag_name))
				.sort(compareVersions)
				.at(-1);
			documentation = providers.find(r => r.tag_name === `documentation-${provider?.tag_name}`);
		}
	}
	if (!documentation) throw new Error("latest provider has no matching documentation release");
	const api = (await inventory(repositories.api))
		.filter(r => stable.test(r.tag_name))
		.sort(compareVersions)
		.at(-1);
	const generalSource = await source(repositories.general, general);
	const enrichment = generalInventory.find(r => r.tag_name === generalSource.tag.replace(/^content-/, "enrichment-"));
	if (enrichment) generalSource.enrichment = await source(repositories.general, enrichment);
	return {
		general: generalSource,
		provider: await source(repositories.provider, provider),
		terraform: await source(repositories.provider, documentation),
		api: await source(repositories.api, api),
	};
}
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.entries(value)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
			.join(",")}}`;
	return JSON.stringify(value);
}
export function assertFreshCorpusSources(built: CorpusSources, latest: CorpusSources): void {
	for (const family of ["general", "terraform", "provider", "api"] as const) {
		if (canonical(built[family]) !== canonical(latest[family]))
			throw new Error(`stale ${family} corpus source: refresh and rebuild before publication`);
	}
}
type CitationFamily = "general" | "terraform" | "api";
type CitationSources = Readonly<Partial<Record<CitationFamily, { readonly version: string; readonly digest: string }>>>;
/** A current archive cannot publish citations attributed to an older or different snapshot. */
export function assertFreshPublicCitationSources(sources: CorpusSources, citations: CitationSources): void {
	const archives = {
		general: "html-to-markdown-content.tar.gz",
		terraform: "canonical-documentation.tar.gz",
		api: `f5xc-api-specs-${sources.api.tag}.zip`,
	};
	for (const family of ["general", "terraform", "api"] as const) {
		const source = sources[family];
		const expected = source.assets[archives[family]];
		if (!expected || citations[family]?.version !== source.tag || citations[family]?.digest !== expected.sha256)
			throw new Error(
				`stale ${family} public citation source: regenerate verified destinations before build and publication`,
			);
	}
}
async function readRecordedCorpusSources(): Promise<CorpusSources> {
	return JSON.parse(
		await readFile(path.join(import.meta.dir, "../../../tools/corpus-sources.json"), "utf8"),
	) as CorpusSources;
}
async function requireSourceRecords(sources: CorpusSources): Promise<CorpusSources> {
	for (const [family, file] of [
		["general", "documentation-release.json"],
		["terraform", "terraform-documentation-release.json"],
		["api", "spec-release.json"],
	] as const) {
		assertSourceRecord(
			sources[family],
			JSON.parse(await readFile(path.join(import.meta.dir, "../../../tools", file), "utf8")),
		);
	}
	return sources;
}
/** Explicit live selection check; a newer release still makes the recorded snapshot stale. */
export async function requireFreshCorpusSources(): Promise<CorpusSources> {
	const built = await readRecordedCorpusSources();
	const latest = await resolveCorpusSources();
	assertFreshCorpusSources(built, latest);
	return requireSourceRecords(latest);
}
/** Reproduce a reviewed snapshot without replacing it with newer releases mid-build. */
export async function requireVerifiedCorpusSources(): Promise<CorpusSources> {
	const built = await readRecordedCorpusSources();
	const verified = await resolveCorpusSources(fetch, ms => Bun.sleep(ms), { snapshot: built });
	return requireSourceRecords(verified);
}
export async function requireVerifiedPublicCitationSources(): Promise<CorpusSources> {
	const sources = await requireVerifiedCorpusSources();
	assertFreshPublicCitationSources(sources, PUBLIC_CITATION_SOURCES);
	return sources;
}
/** Snapshot preparation stays available when derived citations need regeneration. */
export async function requireFreshPublicCitationSources(): Promise<CorpusSources> {
	const sources = await requireFreshCorpusSources();
	assertFreshPublicCitationSources(sources, PUBLIC_CITATION_SOURCES);
	return sources;
}
export function assertSourceRecord(
	source: CorpusSource,
	record: { release_tag: string; source_commit?: string; target_commit?: string; assets: Record<string, unknown> },
): void {
	if (source.tag !== record.release_tag || source.commit !== (record.source_commit ?? record.target_commit))
		throw new Error("stale corpus source record");
	if (canonical(Object.keys(record.assets).sort()) !== canonical(Object.keys(source.assets).sort()))
		throw new Error("stale corpus asset inventory");
	for (const [name, asset] of Object.entries(record.assets)) {
		const expected = source.assets[name];
		if (
			!expected ||
			canonical(asset) !== canonical(typeof asset === "string" ? `sha256:${expected.sha256}` : expected)
		)
			throw new Error(`stale corpus asset record: ${name}`);
	}
}
