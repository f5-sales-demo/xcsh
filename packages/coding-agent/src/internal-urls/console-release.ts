import { createHash } from "node:crypto";

const repository = "f5-sales-demo/console";
const tagPattern = /^catalog-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
type Asset = { name: string; size: number; digest: string | null };
type Release = { tag_name: string; draft: boolean; prerelease: boolean; assets: Asset[] };

export function latestConsoleRelease(releases: Release[]): Release | undefined {
	return releases
		.filter(release => !release.draft && !release.prerelease && tagPattern.test(release.tag_name))
		.sort((a, b) => Bun.semver.order(b.tag_name.slice(9), a.tag_name.slice(9)))[0];
}

export async function fetchLatestConsoleRelease(signal: AbortSignal, fetchAsset?: (name: string) => Promise<Buffer>) {
	const reply = await fetch(`https://api.github.com/repos/${repository}/releases?per_page=100`, {
		headers: { Accept: "application/vnd.github+json" },
		signal,
	});
	if (!reply.ok) throw new Error("Unable to resolve the latest published Console catalogue.");
	const release = latestConsoleRelease((await reply.json()) as Release[]);
	if (!release) throw new Error("No published Console catalogue was found.");
	const download = async (name: string) => {
		const asset = release.assets.find(item => item.name === name);
		if (!asset?.digest || !/^sha256:[a-f0-9]{64}$/.test(asset.digest))
			throw new Error("Published Console asset lacks a SHA-256 digest.");
		const url = `https://github.com/${repository}/releases/download/${release.tag_name}/${name}`;
		const bytes = fetchAsset ? await fetchAsset(name) : await downloadConsoleAsset(url, signal);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		if (asset.size !== bytes.byteLength || asset.digest !== `sha256:${sha256}`)
			throw new Error("Published Console asset does not match its release digest.");
		return bytes;
	};
	return { release, download };
}

async function downloadConsoleAsset(url: string, signal: AbortSignal) {
	const response = await fetch(url, { signal });
	if (!response.ok) throw new Error("Unable to download a published Console asset.");
	return Buffer.from(await response.arrayBuffer());
}
