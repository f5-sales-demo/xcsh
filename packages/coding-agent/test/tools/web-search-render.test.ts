import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { sanitizeText } from "@f5-sales-demo/pi-natives";
import { setTerminalHyperlinks, TERMINAL, visibleWidth } from "@f5-sales-demo/pi-tui";
import { _resetSettingsForTest, Settings } from "../../src/config/settings";
import { getThemeByName } from "../../src/modes/theme/theme";
import { renderSearchCall, renderSearchResult, type SearchRenderDetails } from "../../src/web/search/render";
import type { SearchResponse } from "../../src/web/search/types";

const GLYPH_REGEX = /[✓✔✗✘⚠ⓘ]/;

function makeSearchResponse(overrides?: Partial<SearchResponse>): SearchResponse {
	return {
		provider: "anthropic",
		answer: "Test answer text",
		sources: [
			{ title: "Source 1", url: "https://example.com/1" },
			{ title: "Source 2", url: "https://example.com/2" },
		],
		usage: { inputTokens: 100, outputTokens: 50, searchRequests: 1 },
		model: "claude-haiku-4-5",
		requestId: "msg_test",
		durationMs: 3200,
		...overrides,
	};
}

function makeResult(response: SearchResponse): {
	content: Array<{ type: string; text?: string }>;
	details: SearchRenderDetails;
} {
	return {
		content: [{ type: "text", text: response.answer ?? "" }],
		details: { response },
	};
}

function stripAnsi(str: string): string {
	return str.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("web search render — compact mode (verbose=false)", () => {
	let theme: Awaited<ReturnType<typeof getThemeByName>>;

	beforeEach(async () => {
		theme = await getThemeByName("xcsh-dark");
		expect(theme).toBeDefined();
	});

	describe("renderSearchCall", () => {
		it('outputs Web Search("query") format in compact mode', () => {
			const component = renderSearchCall(
				{ query: "FFIV stock price" },
				{ expanded: false, isPartial: false },
				theme!,
			);
			const lines = component.render(100);
			const text = stripAnsi(lines.join("\n"));
			expect(text).toContain('Web Search("FFIV stock price")');
		});

		it("does not contain box border characters in compact mode", () => {
			const component = renderSearchCall({ query: "test query" }, { expanded: false, isPartial: false }, theme!);
			const lines = component.render(100);
			const text = stripAnsi(lines.join("\n"));
			expect(text).not.toContain("┌");
			expect(text).not.toContain("│");
			expect(text).not.toContain("└");
		});
	});

	describe("renderSearchResult", () => {
		it("outputs compact 'Did N search in Xs' format", () => {
			const response = makeSearchResponse({ durationMs: 3200 });
			const component = renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!);
			const lines = component.render(100);
			const text = stripAnsi(lines.join("\n"));
			expect(text).toContain("Did 1 search in 3s");
		});

		it("uses ⎿ continuation character", () => {
			const response = makeSearchResponse();
			const component = renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!);
			const lines = component.render(100);
			const text = stripAnsi(lines.join("\n"));
			expect(text).toContain("\u23BF");
		});

		it("pluralizes 'searches' when count > 1", () => {
			const response = makeSearchResponse({
				usage: { inputTokens: 100, outputTokens: 50, searchRequests: 3 },
				durationMs: 5000,
			});
			const component = renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!);
			const text = stripAnsi(component.render(100).join("\n"));
			expect(text).toContain("Did 3 searches in 5s");
		});

		it("formats sub-second durations in milliseconds", () => {
			const response = makeSearchResponse({ durationMs: 450 });
			const component = renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!);
			const text = stripAnsi(component.render(100).join("\n"));
			expect(text).toContain("Did 1 search in 450ms");
		});

		it("does not show sources, metadata, or bordered box in compact mode", () => {
			const response = makeSearchResponse();
			const component = renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!);
			const text = stripAnsi(component.render(100).join("\n"));
			expect(text).not.toContain("Provider:");
			expect(text).not.toContain("Sources:");
			expect(text).not.toContain("example.com");
			expect(text).not.toContain("┌");
		});

		it("handles missing durationMs gracefully", () => {
			const response = makeSearchResponse({ durationMs: undefined });
			const component = renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!);
			const text = stripAnsi(component.render(100).join("\n"));
			expect(text).toContain("Did 1 search");
			expect(text).not.toContain("in ");
		});

		it("includes Web Search call header in compact result (mergeCallAndResult)", () => {
			const response = makeSearchResponse({ durationMs: 4000 });
			const component = renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!, {
				query: "FFIV stock price",
			});
			const text = stripAnsi(component.render(100).join("\n"));
			expect(text).toContain('Web Search("FFIV stock price")');
			expect(text).toContain("Did 1 search in 4s");
		});

		it("uses searchQueries for header when args.query is absent", () => {
			const response = makeSearchResponse({
				durationMs: 2000,
				searchQueries: ["FFIV F5 stock price today"],
			});
			const component = renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!);
			const text = stripAnsi(component.render(100).join("\n"));
			expect(text).toContain('Web Search("FFIV F5 stock price today")');
		});

		it("renders header and summary on separate lines", () => {
			const response = makeSearchResponse({ durationMs: 3000 });
			const component = renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!, {
				query: "test",
			});
			const lines = component.render(100);
			const stripped = lines.map(l => stripAnsi(l));
			const headerLine = stripped.find(l => l.includes("Web Search"));
			const summaryLine = stripped.find(l => l.includes("Did 1 search"));
			expect(headerLine).toBeDefined();
			expect(summaryLine).toBeDefined();
			expect(headerLine).not.toBe(summaryLine);
		});
	});
});

describe("web search render — default behavior without Settings", () => {
	let theme: Awaited<ReturnType<typeof getThemeByName>>;

	beforeEach(async () => {
		theme = await getThemeByName("xcsh-dark");
	});

	it("defaults to compact mode when Settings is not initialized", () => {
		const response = makeSearchResponse({ durationMs: 2000 });
		const component = renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!);
		const text = stripAnsi(component.render(100).join("\n"));
		expect(text).toContain("Did 1 search in 2s");
		expect(text).not.toContain("Provider:");
	});

	it("renderSearchCall defaults to compact format without Settings", () => {
		const component = renderSearchCall({ query: "test query" }, { expanded: false, isPartial: false }, theme!);
		const text = stripAnsi(component.render(100).join("\n"));
		expect(text).toContain('Web Search("test query")');
	});
});

describe("web search renderResult has no terminal status glyph (#173)", () => {
	let theme: Awaited<ReturnType<typeof getThemeByName>>;

	beforeEach(async () => {
		theme = await getThemeByName("xcsh-dark");
	});

	it("fallback (no response) renderResult contains no ✓/✗/⚠ after ANSI strip", () => {
		const result = {
			content: [{ type: "text", text: "Some error occurred while searching" }],
			details: undefined,
		};
		const component = renderSearchResult(result as never, { expanded: false, isPartial: false }, theme!);
		const rendered = sanitizeText(component.render(200).join("\n"));
		expect(rendered).not.toMatch(GLYPH_REGEX);
	});

	it("fallback (empty content, no response) renderResult contains no ✓/✗/⚠ after ANSI strip", () => {
		const result = {
			content: [{ type: "text", text: "" }],
			details: undefined,
		};
		const component = renderSearchResult(result as never, { expanded: true, isPartial: false }, theme!);
		const rendered = sanitizeText(component.render(200).join("\n"));
		expect(rendered).not.toMatch(GLYPH_REGEX);
	});

	it("renderSearchCall (pending call phase) contains no terminal glyphs", () => {
		// renderCall is allowed to emit a pending indicator; we verify that no
		// terminal glyphs (✓/✗/⚠) leak into the call-phase text.
		const component = renderSearchCall({ query: "test" }, { expanded: false, isPartial: true }, theme!);
		const rendered = sanitizeText(component.render(200).join("\n"));
		expect(rendered).not.toMatch(GLYPH_REGEX);
	});
});

describe("web search verbose renderResult header has no terminal status glyph (#173)", () => {
	let theme: Awaited<ReturnType<typeof getThemeByName>>;

	beforeAll(async () => {
		_resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "web_search.verbose": true } });
	});

	afterAll(() => {
		_resetSettingsForTest();
	});

	beforeEach(async () => {
		theme = await getThemeByName("xcsh-dark");
	});

	function makeVerboseResponse(overrides?: Partial<SearchResponse>): SearchResponse {
		return {
			provider: "anthropic",
			answer: "Answer body",
			sources: [{ title: "Src", url: "https://example.com/a" }],
			usage: { inputTokens: 100, outputTokens: 50, searchRequests: 1 },
			model: "claude-haiku-4-5",
			requestId: "msg_test",
			durationMs: 1000,
			...overrides,
		};
	}

	function makeVerboseResult(response: SearchResponse): {
		content: Array<{ type: string; text?: string }>;
		details: SearchRenderDetails;
	} {
		return {
			content: [{ type: "text", text: response.answer ?? "" }],
			details: { response },
		};
	}

	it("verbose success header contains no ✓/✗/⚠ after ANSI strip", () => {
		const response = makeVerboseResponse();
		const component = renderSearchResult(makeVerboseResult(response), { expanded: false, isPartial: false }, theme!, {
			query: "test query",
		});
		const rendered = sanitizeText(component.render(200).join("\n"));
		const headerLine = rendered.split("\n")[0] ?? "";
		expect(headerLine).not.toMatch(GLYPH_REGEX);
	});

	it("verbose zero-source header contains no ✓/✗/⚠ after ANSI strip", () => {
		const response = makeVerboseResponse({ sources: [] });
		const component = renderSearchResult(makeVerboseResult(response), { expanded: false, isPartial: false }, theme!, {
			query: "no results",
		});
		const rendered = sanitizeText(component.render(200).join("\n"));
		const headerLine = rendered.split("\n")[0] ?? "";
		expect(headerLine).not.toMatch(GLYPH_REGEX);
	});
});

describe("web search provider and mode evidence", () => {
	it("shows provider and mode in compact output, with model/request evidence on expansion", async () => {
		_resetSettingsForTest();
		const theme = await getThemeByName("xcsh-dark");
		const response = makeSearchResponse({
			provider: "openai",
			mode: "cached",
			model: "active-model",
			requestId: "request-evidence",
			dateGuidance: "year",
		});
		const compact = sanitizeText(
			renderSearchResult(makeResult(response), { expanded: false, isPartial: false }, theme!).render(120).join("\n"),
		);
		expect(compact).toContain("OpenAI");
		expect(compact).toContain("cached");
		expect(compact).not.toContain("request-evidence");
		expect(compact).not.toContain("Date guidance");
		const expanded = sanitizeText(
			renderSearchResult(makeResult(response), { expanded: true, isPartial: false }, theme!).render(120).join("\n"),
		);
		expect(expanded).toContain("active-model");
		expect(expanded).toContain("request-evidence");
		expect(expanded).toContain("Date guidance · past year (best effort)");
	});
});

it("expands image metadata and clickable web citations without fetching assets", async () => {
	const originalHyperlinks = TERMINAL.hyperlinks;
	setTerminalHyperlinks(true);
	try {
		const theme = await getThemeByName("xcsh-dark");
		const response = makeSearchResponse({
			provider: "openai",
			images: [
				{
					imageUrl: "https://images.example/bridge.jpg",
					sourceUrl: "https://example.com/gallery",
					thumbnailUrl: "https://images.example/thumb.jpg",
					caption: "Bridge at dusk",
					width: 1200,
					height: 800,
				},
			],
			citations: [{ title: "Official", url: "https://example.com/citation", citedText: "Quoted detail" }],
		});
		const rendered = renderSearchResult(makeResult(response), { expanded: true, isPartial: false }, theme!)
			.render(160)
			.join("\n");
		expect(rendered).toContain("Bridge at dusk");
		expect(rendered).toContain("1200 × 800");
		expect(rendered).toContain("https://images.example/bridge.jpg");
		expect(rendered).toContain("https://example.com/citation");
		expect(rendered).toContain("\x1b]8;;https://images.example/bridge.jpg");
		expect(rendered).toContain("\x1b]8;;https://example.com/citation");
	} finally {
		setTerminalHyperlinks(originalHyperlinks);
	}
});

it("keeps partial search evidence visible on error expansion", async () => {
	const theme = await getThemeByName("xcsh-dark");
	const result = makeResult(makeSearchResponse());
	result.details.error = "max_uses_exceeded";
	const text = sanitizeText(
		renderSearchResult(result, { expanded: true, isPartial: false }, theme!).render(120).join("\n"),
	);
	expect(text).toContain("max_uses_exceeded");
	expect(text).toContain("https://example.com/1");
});

it("renders Markdown answers and groups repeated source URLs with distinct evidence", async () => {
	const answer =
		"Overview paragraph.\n\n| Signal | State |\n| --- | --- |\n| WAF | Active |\n\n- First item\n- Second item";
	const response = makeSearchResponse({
		answer,
		sources: [
			{ title: "https://example.com/advisory", url: "https://example.com/advisory", snippet: "First excerpt" },
			{ title: "Advisory", url: "https://example.com/advisory", snippet: "Second excerpt" },
		],
		citations: [
			{ title: "Advisory", url: "https://example.com/advisory", citedText: "Quoted point A" },
			{ title: "Advisory", url: "https://example.com/advisory", citedText: "Quoted point B" },
			{ title: "Other", url: "https://example.com/other", citedText: "Separate point" },
		],
	});
	for (const appearance of ["xcsh-dark", "xcsh-light"] as const) {
		const theme = await getThemeByName(appearance);
		for (const width of [40, 76, 120, 153]) {
			const lines = renderSearchResult(makeResult(response), { expanded: true, isPartial: false }, theme!).render(
				width,
			);
			const text = sanitizeText(lines.join("\n"));
			expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
			expect(text).toContain("Overview paragraph.");
			expect(text).toContain("Signal");
			expect(text).toContain("Active");
			expect(text).not.toContain("| --- | --- |");
			expect(text).toContain("First item");
			expect(text).toContain("Second item");
			expect(text.match(/https:\/\/example.com\/advisory/g)).toHaveLength(1);
			expect(text).not.toContain("example.com (example.com)");
			for (const excerpt of [
				"First excerpt",
				"Second excerpt",
				"Citation 1: Quoted point A",
				"Citation 2: Quoted point B",
				"Citation 3: Separate point",
			])
				expect(text).toContain(excerpt);
			expect(text).toContain("https://example.com/other");
			expect(text.match(/Citations:/g)).toBeNull();
			expect(text.match(/Provider:/g)).toBeNull();
		}
	}
});

it("wraps older text-only search results without dropping words", async () => {
	const theme = await getThemeByName("xcsh-dark");
	const content =
		"Legacy result with a long sentence whose last words must remain visible in the wrapped terminal output.";
	const lines = renderSearchResult(
		{ content: [{ type: "text", text: content }] },
		{ expanded: true, isPartial: false },
		theme!,
	).render(40);
	expect(lines.every(line => visibleWidth(line) <= 40)).toBe(true);
	expect(sanitizeText(lines.join(" "))).toContain("wrapped terminal output.");
});

it("caps citation-derived source groups at the requested text-source limit", async () => {
	const theme = await getThemeByName("xcsh-dark");
	const response = makeSearchResponse({
		provider: "openai",
		citations: [
			{ title: "Source 1", url: "https://example.com/1" },
			{ title: "Citation only", url: "https://example.com/3" },
		],
	});
	const result = makeResult(response);
	result.details.sourceLimit = 2;
	for (const error of [undefined, "provider incomplete"]) {
		result.details.error = error;
		const text = sanitizeText(
			renderSearchResult(result, { expanded: true, isPartial: false }, theme!).render(120).join("\n"),
		);
		expect(text).toContain("2 sources");
		expect(text).toContain("2 citations");
		expect(text).toContain("https://example.com/1");
		expect(text).toContain("https://example.com/2");
		expect(text).not.toContain("https://example.com/3");
		if (error) expect(text).toContain(error);
	}
});
