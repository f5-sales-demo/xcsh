import { expect, test } from "bun:test";
import { latestConsoleRelease } from "../src/internal-urls/console-release";
import { verifySurveyCatalogue } from "../src/services/chrome-console/survey-catalog-release";
import { digest } from "../src/services/chrome-console/survey-queue";

test("selects the newest stable Console release independently of publication flags or list order", () => {
	const release = (tag_name: string, draft = false, prerelease = false) => ({
		tag_name,
		draft,
		prerelease,
		assets: [],
	});
	const latest = release("catalog-v1.12.0");
	expect(
		latestConsoleRelease([
			release("catalog-v1.9.0"),
			release("catalog-v1.13.0", true),
			release("catalog-v2.0.0", false, true),
			release("v4.0.0"),
			latest,
		]),
	).toEqual(latest);
});

test("validates the release manifest before parsing the catalogue", () => {
	const catalogue = Buffer.from("{}");
	const revision = "a".repeat(40);
	const manifest = Buffer.from(
		JSON.stringify({
			console_source: { repository: "f5-sales-demo/console", revision },
			files: { "catalog.json": { bytes: catalogue.length, sha256: digest(catalogue) } },
		}),
	);
	expect(verifySurveyCatalogue(catalogue, manifest)).toEqual({ baseline: digest(catalogue), catalogue: {}, revision });
	expect(() => verifySurveyCatalogue(Buffer.from("[]"), manifest)).toThrow("published manifest");
});
