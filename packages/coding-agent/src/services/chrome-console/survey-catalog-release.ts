import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fetchLatestConsoleRelease } from "../../internal-urls/console-release";
import { digest } from "./survey-queue";

const repository = "f5-sales-demo/console";
export function verifySurveyCatalogue(catalogue: Uint8Array, manifest: Uint8Array) {
	const parsed = JSON.parse(Buffer.from(manifest).toString("utf8"));
	const baseline = digest(catalogue);
	const entry = parsed.files?.["catalog.json"];
	const source = parsed.console_source;
	if (
		entry?.sha256 !== baseline ||
		entry.bytes !== catalogue.byteLength ||
		source?.repository !== repository ||
		!/^[a-f0-9]{40}$/.test(source.revision)
	)
		throw new Error("The Console catalogue does not match its published manifest.");
	return {
		baseline,
		catalogue: JSON.parse(Buffer.from(catalogue).toString("utf8")),
		revision: source.revision as string,
	};
}

export async function loadSurveyCatalogue(input: string | undefined, signal: AbortSignal) {
	if (input) {
		const [catalogue, manifest] = await Promise.all([
			readFile(input, { signal }),
			readFile(join(dirname(input), "manifest.json"), { signal }),
		]);
		return verifySurveyCatalogue(catalogue, manifest);
	}

	const { download } = await fetchLatestConsoleRelease(signal);
	const [catalogue, manifest] = await Promise.all([download("catalog.json"), download("manifest.json")]);
	return verifySurveyCatalogue(catalogue, manifest);
}
