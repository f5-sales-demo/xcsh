/**
 * Placeholder hygiene guard (#2650)
 *
 * STYLE_GUIDE.md bans ACME as a placeholder organisation, tenant, domain or header. Two reasons,
 * and the second is why this is a guard and not a style note: in networking and TLS content the
 * name already belongs to RFC 8555, the certificate-issuance protocol. A fake company called ACME
 * makes our own documentation ambiguous about a live registered protocol. It is also not
 * trademark-cleared, and `acme.com` resolves to a real party.
 *
 * The name is legitimate in two categories, both preserved below: RFC 8555 vocabulary and passages
 * that state the prohibition.
 */

import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { SPECIFICATION_BASE64, SPECIFICATION_SHA256 } from "../../f5-core/src/api-spec-index.generated";
import { countAcmePlaceholderOccurrences } from "../scripts/sanitize-generated-content";
import type { ConsoleSearchIndex } from "../src/internal-urls/console-link-types";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

/**
 * Files whose whole point is to name the thing they ban, or to rewrite it — including this one.
 *
 * Self-exemption is load-bearing: `git grep` searches the index, so while this file was untracked it
 * was invisible to its own scan and passed locally, then failed in CI the moment it was committed.
 */
const ALLOWED_FILES = new Set([
	"CLAUDE.md",
	"CONTRIBUTING.md",
	"README.md",
	"STYLE_GUIDE.md",
	"packages/coding-agent/scripts/generate-api-spec-index.ts",
	"packages/coding-agent/scripts/sanitize-generated-content.ts",
	"packages/coding-agent/test/placeholder-hygiene.test.ts",
	"packages/coding-agent/test/scripts/sanitize-generated-content.test.ts",
]);
const CONTACT_EMAIL_RE = /(?<![:/])\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]+)\b/g;
const RESERVED_EMAIL_DOMAINS = new Set(["example.com", "example.net", "example.org"]);

const BINARY_EXTENSIONS = new Set([
	".gif",
	".gz",
	".ico",
	".jpeg",
	".jpg",
	".node",
	".png",
	".ttf",
	".webp",
	".woff",
	".woff2",
	".zip",
]);
// Compressed payloads can contain random lexical matches in their base64 encoding.
// The specification payload is decoded and checked separately below.
const OPAQUE_GENERATED_ARTIFACTS = new Set([
	"packages/coding-agent/src/internal-urls/terraform-index.generated.ts",
	"packages/coding-agent/src/internal-urls/api-catalog-qmd-index.generated.ts",
	"packages/f5-core/src/api-spec-index.generated.ts",
	"packages/coding-agent/src/modes/components/regional-edge-admin-boundary-data.generated.ts",
	"packages/coding-agent/src/modes/components/regional-edge-water-data.generated.ts",
]);
// This guard invokes `git grep` over the full tracked index. Under the 10-worker CI suite it can
// briefly contend with other index-heavy guards and native builds. Keep the deadline bounded, but
// allow the observed full-suite contention window rather than turning a successful strict scan
// into a flaky failure.
const TRACKED_INDEX_SCAN_TIMEOUT_MS = 60_000;

/**
 * Tracked files that mention the name at all. `git grep` does the scan in C over the index; reading
 * all ~3,500 tracked files in JS takes seconds, mostly on the multi-megabyte generated spec index.
 */
function candidateFiles(): string[] {
	try {
		return execFileSync("git", ["grep", "-lIi", "-e", "acme"], {
			cwd: REPO_ROOT,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		})
			.split("\n")
			.filter(Boolean);
	} catch (err) {
		// git grep exits 1 with no output when nothing matches, which is a pass, not a failure.
		if ((err as { status?: number }).status === 1) return [];
		throw err;
	}
}

function checkableText(path: string, text: string): string {
	if (path !== "packages/coding-agent/src/internal-urls/console-navigation.generated.json") return text;
	const index = JSON.parse(text) as ConsoleSearchIndex;
	const rows = index.tokens.acme;
	// The inverted index can emit an isolated token for the verified protocol label.
	// Every occurrence in labels, route keys and other tokens is still checked.
	if (!rows?.length || !rows.every(row => index.entries[row]?.[2] === "ACME Issuers")) return text;
	delete index.tokens.acme;
	return JSON.stringify(index);
}

describe("placeholder hygiene", () => {
	it(
		"no tracked file uses ACME as a placeholder organisation, tenant or domain",
		() => {
			const offenders: string[] = [];

			for (const rel of candidateFiles()) {
				if (ALLOWED_FILES.has(rel)) continue;
				if (BINARY_EXTENSIONS.has(path.extname(rel).toLowerCase())) continue;
				if (OPAQUE_GENERATED_ARTIFACTS.has(rel)) continue;

				const abs = path.join(REPO_ROOT, rel);
				let text: string;
				try {
					text = fs.readFileSync(abs, "utf8");
				} catch {
					continue; // deleted between listing and read, or unreadable
				}
				if (!/acme/i.test(text)) continue;

				const count = countAcmePlaceholderOccurrences(checkableText(rel, text));
				if (count > 0) offenders.push(`${rel} (${count})`);
			}

			expect(offenders).toEqual([]);
		},
		TRACKED_INDEX_SCAN_TIMEOUT_MS,
	);

	it("keeps the RFC 8555 DNS-01 record label, which is the protocol and not the placeholder", () => {
		// Guards the guard: a blanket rename would silently destroy upstream API documentation.
		const generated = path.join(REPO_ROOT, "packages/coding-agent/src/internal-urls/api-spec-index.generated.ts");
		const text = fs.readFileSync(generated, "utf8");
		expect(text).toContain("_acme-challenge");
	});

	it("exempts only reviewed opaque compressed payloads", () => {
		expect([...OPAQUE_GENERATED_ARTIFACTS]).toEqual([
			"packages/coding-agent/src/internal-urls/terraform-index.generated.ts",
			"packages/coding-agent/src/internal-urls/api-catalog-qmd-index.generated.ts",
			"packages/f5-core/src/api-spec-index.generated.ts",
			"packages/coding-agent/src/modes/components/regional-edge-admin-boundary-data.generated.ts",
			"packages/coding-agent/src/modes/components/regional-edge-water-data.generated.ts",
		]);
		const qmdIndex = fs.readFileSync(
			path.join(REPO_ROOT, "packages/coding-agent/src/internal-urls/api-catalog-qmd-index.generated.ts"),
			"utf8",
		);
		expect(qmdIndex).toContain("gzipBase64:");
	});

	it("checks the decoded pinned core specification and preserves RFC 8555 vocabulary", () => {
		const bytes = gunzipSync(Buffer.from(SPECIFICATION_BASE64, "base64"), {
			maxOutputLength: 256 * 1024 * 1024,
		});
		expect(createHash("sha256").update(bytes).digest("hex")).toBe(SPECIFICATION_SHA256);
		const text = bytes.toString("utf8");
		expect(countAcmePlaceholderOccurrences(text)).toBe(0);
		expect(text).toContain("_acme-challenge");
		const offenders = [...text.matchAll(CONTACT_EMAIL_RE)].filter(
			match => !RESERVED_EMAIL_DOMAINS.has(match[1].toLowerCase()),
		);
		expect(offenders).toEqual([]);
	});

	it("the spec-index generator sanitises its output, so regeneration cannot reintroduce the placeholder", () => {
		const generator = path.join(REPO_ROOT, "packages/coding-agent/scripts/generate-api-spec-index.ts");
		const text = fs.readFileSync(generator, "utf8");
		// Both emitted artifacts must go through the sanitiser, or the next upstream sync undoes #2650.
		// Matched loosely on purpose: sanitisers compose (#2677 wraps this one), and pinning the exact
		// call text made this assertion fail for a correct change rather than an incorrect one.
		expect(text).toMatch(/Bun\.write\(\s*outputPath,\s*[^;]*sanitizeAcmePlaceholders\(output\)/);
		expect(text).toMatch(/Bun\.write\([^;]*catalogOutputPath,[^;]*sanitizeAcmePlaceholders\(catalogOutput\)/);
		// Contact addresses at real domains are sanitised at the same write sites (#2677).
		expect(text).toMatch(/Bun\.write\(\s*outputPath,\s*[^;]*sanitizeEmails\(/);
		expect(text).toMatch(/Bun\.write\([^;]*catalogOutputPath,[^;]*sanitizeEmails\(/);
		// Globally routable examples are rewritten into RFC 5737 space at both write sites (#2674).
		expect(text).toMatch(/Bun\.write\(\s*outputPath,\s*[^;]*sanitizePublicIpv4Examples\(/);
		expect(text).toMatch(/Bun\.write\([^;]*catalogOutputPath,[^;]*sanitizePublicIpv4Examples\(/);

		const consoleGenerator = fs.readFileSync(
			path.join(REPO_ROOT, "packages/coding-agent/scripts/generate-console-catalog.ts"),
			"utf8",
		);
		expect(consoleGenerator).toMatch(/Bun\.write\(outputPath,[^;]*sanitizePublicIpv4Examples\(/);
	});

	it("generated API indexes contain only reserved-domain contact addresses", () => {
		const generatedFiles = [
			"packages/coding-agent/src/internal-urls/api-spec-index.generated.ts",
			"packages/coding-agent/src/internal-urls/api-catalog-index.generated.ts",
		];
		const offenders: string[] = [];

		for (const rel of generatedFiles) {
			const text = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
			let count = 0;
			for (const match of text.matchAll(CONTACT_EMAIL_RE)) {
				if (!RESERVED_EMAIL_DOMAINS.has(match[1].toLowerCase())) count++;
			}
			if (count > 0) offenders.push(`${rel} (${count})`);
		}

		expect(offenders).toEqual([]);
	}, 15_000);
});
