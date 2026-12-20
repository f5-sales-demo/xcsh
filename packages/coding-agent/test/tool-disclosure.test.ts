import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AgentTool, PluginPresentation } from "@f5-sales-demo/pi-agent-core";
import { TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme } from "../src/modes/theme/theme";

beforeAll(async () => {
	await Settings.init({ inMemory: true });
	await initTheme(false, "unicode");
});

afterAll(() => _resetSettingsForTest());

const text = (card: ToolExecutionComponent, width = 76) => Bun.stripANSI(card.render(width).join("\n"));
const ui = new TUI(new VirtualTerminal(76, 18));
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/q842xAAAAABJRU5ErkJggg==";

function readCard(readArtifact?: (id: string) => Promise<string | undefined>) {
	return new ToolExecutionComponent(
		"read",
		{ path: "fixture.txt" },
		{ readArtifact, showImages: false },
		undefined,
		ui,
		"/tmp",
		"read-1",
	);
}

function completion(artifactId: string) {
	return {
		content: [
			{ type: "text", text: "Retained tail" },
			{ type: "image", data: png, mimeType: "image/png" },
		],
		details: {
			meta: {
				truncation: {
					direction: "tail",
					truncatedBy: "lines",
					artifactId,
					totalLines: 30,
					totalBytes: 200,
					outputLines: 1,
					outputBytes: 13,
				},
			},
		},
	};
}

test("loads a read artifact lazily, keeps its image under the same control, and reuses loaded text", async () => {
	const requested: string[] = [];
	const card = readCard(async id => {
		requested.push(id);
		return "Beginning of artifact\nAuthorization: Bearer private-credential\nLast retained line";
	});
	const result = completion("7");
	card.updateResult(result, true);
	expect(text(card)).toContain("Show details");
	expect(text(card)).not.toContain("Retained tail");
	expect(requested).toEqual([]);
	card.setDisclosure(true, false, "Alt+O");
	expect(text(card)).toContain("Retained tail");
	expect(text(card)).toContain("image");
	expect(requested).toEqual([]);
	card.updateResult(result);
	expect(text(card)).toContain("Loading retained output");
	await new Promise(resolve => setImmediate(resolve));
	expect(text(card)).toContain("Beginning of artifact");
	expect(text(card)).toContain("Last retained line");
	expect(text(card)).not.toContain("private-credential");
	card.setDisclosure(false, false, "Alt+O");
	expect(text(card)).not.toContain("Beginning of artifact");
	card.setDisclosure(true, false, "Alt+O");
	expect(text(card)).toContain("Beginning of artifact");
	expect(requested).toEqual(["7"]);
});

test("shows the retained tail and missing-artifact notice when the artifact cannot be opened", async () => {
	const card = readCard(async () => undefined);
	card.updateResult(completion("8"));
	card.setDisclosure(true, false, "Ctrl+O");
	text(card);
	await new Promise(resolve => setImmediate(resolve));
	expect(text(card)).toContain("Retained output unavailable (artifact://8).");
	expect(text(card)).toContain("Retained tail");
});

test("keeps complete plugin sections and retained evidence when adapters throw", () => {
	const rows = Array.from({ length: 320 }, (_, index) => ({ name: `item-${index}`, value: `value-${index}` }));
	const presentation: PluginPresentation = {
		result: (_result, options) => ({
			summary: "Marketplace domain summary",
			warnings: ["Partial inventory"],
			expandedEvidence: "provided",
			sections: [
				{
					kind: "table",
					columns: [{ key: "name" }, { key: "value" }],
					rows: options.expanded ? rows : rows.slice(0, 3),
				},
			],
		}),
	};
	const tool = { label: "Marketplace fixture", presentation } as AgentTool;
	const card = new ToolExecutionComponent("marketplace_probe", {}, {}, tool, ui, "/tmp", "plugin-1");
	const retained = Array.from({ length: 340 }, (_, index) => `retained-line-${index}`).join("\n");
	card.updateResult({
		content: [{ type: "text", text: retained }],
		details: { password: "secret-value", status: "kept" },
	});
	expect(text(card)).toContain("Marketplace domain summary");
	expect(text(card)).toContain("Partial inventory");
	expect(text(card)).not.toContain("item-0");
	card.setDisclosure(true, false, "Ctrl+O");
	expect(text(card, 35)).toContain("item-319");
	expect(card.render(35).every(line => visibleWidth(line) <= 35)).toBe(true);
	presentation.result = () => {
		throw new Error("broken adapter");
	};
	const fallback = text(card, 35);
	expect(fallback).toContain("retained-line-339");
	expect(fallback).toContain("status: kept");
	expect(fallback).not.toContain("secret-value");
});
