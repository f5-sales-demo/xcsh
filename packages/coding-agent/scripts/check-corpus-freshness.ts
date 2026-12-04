import { requireFreshPublicCitationSources, requireVerifiedPublicCitationSources } from "./corpus-sources";

if (process.argv.includes("--verified-snapshot")) {
	await requireVerifiedPublicCitationSources();
	console.log("Captured corpus sources and citations verified for publication.");
} else {
	await requireFreshPublicCitationSources();
	console.log("All corpus sources remain current at publication.");
}
