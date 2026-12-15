import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CombinedAutocompleteProvider } from "@f5-sales-demo/pi-tui/autocomplete";

describe("CombinedAutocompleteProvider", () => {
	it("lists canonical commands A-Z regardless of catalog order", async () => {
		const provider = new CombinedAutocompleteProvider(
			[
				{ name: "Zeta", description: "Last action" },
				{ name: "status-report", description: "Show detailed state" },
				{ name: "beta", description: "Second action" },
				{ name: "Start", description: "Start session" },
				{ name: "status", description: "Show state" },
				{ name: "alpha", description: "First action" },
			],
			"/tmp",
		);
		const suggest = async (text: string) =>
			(await provider.getSuggestions([text], 0, text.length))?.items.map(item => item.value);
		expect(await suggest("/")).toEqual(["alpha", "beta", "Start", "status", "status-report", "Zeta"]);
		expect(await suggest("/ST")).toEqual(["Start", "status", "status-report"]);
		expect(await suggest("/status")).toEqual(["status", "status-report"]);
		expect(await suggest("/scope")).toBeUndefined();
		expect(await suggest("/art")).toBeUndefined();
	});

	it("keeps catalog precedence for command names equal ignoring case", async () => {
		const provider = new CombinedAutocompleteProvider(
			[{ name: "ZETA" }, { name: "alpha" }, { name: "ALPHA" }, { name: "beta" }],
			"/tmp",
		);
		const result = await provider.getSuggestions(["/"], 0, 1);
		expect(result?.items.map(item => item.value)).toEqual(["alpha", "ALPHA", "beta", "ZETA"]);
	});

	it("prioritizes exact matches before live usage and keeps alphabetical ties", async () => {
		const usage = new Map([
			["settings", 3],
			["session", 3],
			["start", 2],
		]);
		const provider = new CombinedAutocompleteProvider(
			["settings", "start", "session", "set", "plugins"].map(name => ({ name })),
			"/tmp",
			{ getUsage: () => usage, isRetiredName: name => name.toLowerCase() === "plugin" },
		);
		const suggest = async (text: string) =>
			(await provider.getSuggestions([text], 0, text.length))?.items.map(item => item.value);
		expect(await suggest("/")).toEqual(["session", "settings", "start", "plugins", "set"]);
		expect(await suggest("/SET")).toEqual(["set", "settings"]);
		usage.set("set", 4);
		expect(await suggest("/")).toEqual(["set", "session", "settings", "start", "plugins"]);
		expect(provider.getSlashNameSuggestions("/PLUGIN")?.items).toEqual([
			{ label: "/plugins", value: "plugins", unselectedEnter: "submit-typed" },
		]);
	});

	it("replaces the complete token and preserves arguments surrounding the cursor", () => {
		const provider = new CombinedAutocompleteProvider([], "/tmp");
		const item = { value: "plugins", label: "/plugins" };
		const completion = provider.applyCompletion(["/plugZZ  marketplace list", "draft"], 0, 5, item, "/plug");
		expect(completion.lines).toEqual(["/plugins  marketplace list", "draft"]);
	});

	it("retains command argument completions and inline hints", async () => {
		const provider = new CombinedAutocompleteProvider(
			[
				{
					name: "route",
					getArgumentCompletions: prefix =>
						prefix === "sta" ? [{ value: "status", label: "status", hint: "Show route" }] : null,
					getInlineHint: () => "status",
				},
			],
			"/tmp",
		);
		expect((await provider.getSuggestions(["/route sta"], 0, 10))?.items[0]?.hint).toBe("Show route");
		expect(provider.getInlineHint?.(["/route "], 0, 7)).toBe("status");
	});

	describe("extractPathPrefix", () => {
		it("extracts / from 'hey /' when forced", async () => {
			const provider = new CombinedAutocompleteProvider([], "/tmp");
			const lines = ["hey /"];
			const cursorLine = 0;
			const cursorCol = 5; // After the "/"

			const result = await provider.getForceFileSuggestions(lines, cursorLine, cursorCol);

			expect(result).not.toBeNull();
			if (result) {
				expect(result.prefix).toBe("/");
			}
		});

		it("extracts /A from '/A' when forced", async () => {
			const provider = new CombinedAutocompleteProvider([], "/tmp");
			const lines = ["/A"];
			const cursorLine = 0;
			const cursorCol = 2; // After the "A"

			const result = await provider.getForceFileSuggestions(lines, cursorLine, cursorCol);

			// This might return null if /A doesn't match anything, which is fine
			// We're mainly testing that the prefix extraction works
			if (result) {
				expect(result.prefix).toBe("/A");
			}
		});

		it("does not trigger for slash commands", async () => {
			const provider = new CombinedAutocompleteProvider([], "/tmp");
			const lines = ["/model"];
			const cursorLine = 0;
			const cursorCol = 6; // After "model"

			const result = await provider.getForceFileSuggestions(lines, cursorLine, cursorCol);

			expect(result).toBe(null);
		});

		it("triggers for absolute paths after slash command argument", async () => {
			const provider = new CombinedAutocompleteProvider([], "/tmp");
			const lines = ["/command /"];
			const cursorLine = 0;
			const cursorCol = 10; // After the second "/"

			const result = await provider.getForceFileSuggestions(lines, cursorLine, cursorCol);

			expect(result).not.toBeNull();
			if (result) {
				expect(result.prefix).toBe("/");
			}
		});
	});

	describe("@ completion suffixes", () => {
		it.each([
			["see @pack", "@packages/", "see @packages/"],
			['see @"my fold', '@"my folder/', 'see @"my folder/'],
			["see @packages\\", "@packages\\", "see @packages\\"],
		])("does not append a space to directory completion %s", (line, value, expected) => {
			const provider = new CombinedAutocompleteProvider([], "/tmp");
			const prefix = line.slice(line.lastIndexOf("@"));
			const result = provider.applyCompletion([line], 0, line.length, { value, label: value.slice(1) }, prefix);

			expect(result.lines[0]).toBe(expected);
			expect(result.cursorCol).toBe(expected.length);
		});

		it("retains the trailing space for a completed file", () => {
			const provider = new CombinedAutocompleteProvider([], "/tmp");
			const result = provider.applyCompletion(
				["see @inde"],
				0,
				"see @inde".length,
				{ value: "@index.ts", label: "index.ts" },
				"@inde",
			);

			expect(result.lines[0]).toBe("see @index.ts ");
			expect(result.cursorCol).toBe("see @index.ts ".length);
		});
	});

	describe("hidden paths", () => {
		let baseDir: string;

		beforeEach(() => {
			baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "autocomplete-test-"));
		});

		afterEach(() => {
			fs.rmSync(baseDir, { recursive: true, force: true });
		});

		it("matches segmented filenames from abbreviated fuzzy query", async () => {
			fs.writeFileSync(path.join(baseDir, "history-search.ts"), "export const x = 1;\n");

			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = "@histsr";
			const result = await provider.getSuggestions([line], 0, line.length);

			const values = result?.items.map(item => item.value) ?? [];
			expect(values).toContain("@history-search.ts");
		});
		it("includes hidden paths but excludes .git", async () => {
			for (const dir of [".github", ".git"]) {
				fs.mkdirSync(path.join(baseDir, dir), { recursive: true });
			}
			fs.mkdirSync(path.join(baseDir, ".github", "workflows"), { recursive: true });
			fs.writeFileSync(path.join(baseDir, ".github", "workflows", "ci.yml"), "name: ci");
			fs.writeFileSync(path.join(baseDir, ".git", "config"), "[core]");

			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = "@";
			const result = await provider.getSuggestions([line], 0, line.length);

			const values = result?.items.map(item => item.value) ?? [];
			expect(values).toContain("@.github/");
			expect(values.some(value => value === "@.git" || value.startsWith("@.git/"))).toBe(false);
		});
	});

	describe("@ fuzzy search scoped paths", () => {
		let rootDir: string;
		let baseDir: string;
		let outsideDir: string;

		beforeEach(() => {
			rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "autocomplete-scope-test-"));
			baseDir = path.join(rootDir, "cwd");
			outsideDir = path.join(rootDir, "outside");
			fs.mkdirSync(baseDir, { recursive: true });
			fs.mkdirSync(outsideDir, { recursive: true });
		});

		afterEach(() => {
			fs.rmSync(rootDir, { recursive: true, force: true });
		});

		it("prefers direct relative matches and only browses immediate children after a slash", async () => {
			fs.mkdirSync(path.join(baseDir, "docs", "images"), { recursive: true });
			fs.writeFileSync(path.join(baseDir, "docs", "mac-prototypes.md"), "");
			fs.writeFileSync(path.join(baseDir, "docs", "images", "mac-prototypes.png"), "");
			const provider = new CombinedAutocompleteProvider([], baseDir);

			for (const [line, expected] of [
				["@docs/mac-p", ["@docs/mac-prototypes.md"]],
				["@docs/", ["@docs/images/", "@docs/mac-prototypes.md"]],
			] as const) {
				const result = await provider.getSuggestions([line], 0, line.length);
				expect(result?.items.map(item => item.value)).toEqual([...expected]);
			}
		});

		it("only matches basename prefixes for absolute and home-relative paths", async () => {
			fs.mkdirSync(path.join(outsideDir, "nested"));
			fs.writeFileSync(path.join(outsideDir, "manual.md"), "");
			fs.writeFileSync(path.join(outsideDir, "nested", "manual.md"), "");
			const provider = new CombinedAutocompleteProvider([], baseDir);

			for (const dir of [outsideDir, `~/${path.relative(os.homedir(), outsideDir)}`]) {
				const prefix = `@${dir}/man`;
				const result = await provider.getSuggestions([prefix], 0, prefix.length);
				expect(result?.items.map(item => item.value)).toEqual([`@${dir}/manual.md`]);

				const fuzzy = `@${dir}/mnl`;
				expect(await provider.getSuggestions([fuzzy], 0, fuzzy.length)).toBeNull();
			}
		});

		it("shows parent folders for fuzzy matches when they provide context", async () => {
			const nested = "reports/東京";
			const label = "Quarterly Review.pptx";
			fs.mkdirSync(path.join(baseDir, nested), { recursive: true });
			for (const file of [label, `${nested}/${label}`, "root-unique.md", `${nested}/nested-unique.md`]) {
				fs.writeFileSync(path.join(baseDir, file), "");
			}
			const provider = new CombinedAutocompleteProvider([], baseDir);
			const suggest = (prefix: string) => provider.getSuggestions([prefix], 0, prefix.length);
			const duplicates = await suggest("@qrv");
			expect(duplicates?.items).toHaveLength(2);
			expect(duplicates?.items).toEqual(
				expect.arrayContaining([
					{ label, value: `@"${label}"`, description: "." },
					{ label, value: `@"${nested}/${label}"`, description: nested },
				]),
			);
			expect((await suggest("@rootunq"))?.items).toEqual([{ label: "root-unique.md", value: "@root-unique.md" }]);
			expect((await suggest("@nstunq"))?.items).toEqual([
				{ label: "nested-unique.md", value: `@${nested}/nested-unique.md`, description: nested },
			]);
			expect((await suggest('@"./reports/東京/Q'))?.items).toEqual([{ label, value: `@"./${nested}/${label}"` }]);
		});

		it("replaces the full mention after a caret edit and preserves surrounding text", () => {
			const provider = new CombinedAutocompleteProvider([], baseDir);
			const prefix = '@"docs/mac';
			const before = `see ${prefix}`;
			const line = `${before} old.md" for details`;
			const value = '@"docs/mac prototypes.md"';
			const result = provider.applyCompletion(
				[line],
				0,
				before.length,
				{ value, label: "mac prototypes.md" },
				prefix,
			);
			expect(result.lines).toEqual(['see @"docs/mac prototypes.md" for details']);
			expect(result.cursorCol).toBe('see @"docs/mac prototypes.md" '.length);
		});

		it("scopes @ fuzzy search to the typed relative path prefix", async () => {
			fs.writeFileSync(path.join(baseDir, "alpha-local.ts"), "export const local = 1;\n");
			fs.mkdirSync(path.join(outsideDir, "nested", "deeper"), { recursive: true });
			fs.writeFileSync(path.join(outsideDir, "nested", "alpha.ts"), "export const alpha = 1;\n");
			fs.writeFileSync(path.join(outsideDir, "nested", "deeper", "also-alpha.ts"), "export const also = 1;\n");
			fs.writeFileSync(path.join(outsideDir, "nested", "deeper", "zzz.ts"), "export const zzz = 1;\n");

			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = "@../outside/a";
			const result = await provider.getSuggestions([line], 0, line.length);

			const values = result?.items.map(item => item.value) ?? [];
			expect(values).toContain("@../outside/nested/alpha.ts");
			expect(values).toContain("@../outside/nested/deeper/also-alpha.ts");
			expect(values).not.toContain("@../outside/nested/deeper/zzz.ts");
			expect(values.some(value => value.includes("alpha-local.ts"))).toBe(false);
		});
	});
	describe("dot-slash path completion", () => {
		let baseDir: string;

		beforeEach(() => {
			baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "autocomplete-dot-slash-test-"));
		});

		afterEach(() => {
			fs.rmSync(baseDir, { recursive: true, force: true });
		});

		it("preserves ./ prefix when completing files", async () => {
			fs.writeFileSync(path.join(baseDir, "update.sh"), "#!/bin/sh\n");
			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = "./up";
			const result = await provider.getForceFileSuggestions([line], 0, line.length);
			expect(result).not.toBeNull();
			const values = result?.items.map(item => item.value) ?? [];
			expect(values).toContain("./update.sh");
		});

		it("preserves ./ prefix when completing directories", async () => {
			fs.mkdirSync(path.join(baseDir, "src"), { recursive: true });
			fs.writeFileSync(path.join(baseDir, "src", "index.ts"), "export {};\n");
			const provider = new CombinedAutocompleteProvider([], baseDir);
			const line = "./sr";
			const result = await provider.getForceFileSuggestions([line], 0, line.length);
			expect(result).not.toBeNull();
			const values = result?.items.map(item => item.value) ?? [];
			expect(values).toContain("./src/");
		});
	});
});
