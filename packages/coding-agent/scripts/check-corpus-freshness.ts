import path from "node:path";
import { requireFreshPublicCitationSources, requireVerifiedPublicCitationSources } from "./corpus-sources";
import { verifyReleaseCorpus } from "./release-corpus-snapshot";

const tag = process.argv.find(arg => arg.startsWith("--release-tag="))?.slice("--release-tag=".length);
if (tag !== undefined) await verifyReleaseCorpus(path.resolve(import.meta.dir, "../../.."), tag);

if (process.argv.includes("--verified-snapshot") || tag !== undefined) {
	await requireVerifiedPublicCitationSources();
	console.log("Captured corpus sources and citations verified for publication.");
} else {
	await requireFreshPublicCitationSources();
	console.log("All corpus sources remain current at publication.");
}
