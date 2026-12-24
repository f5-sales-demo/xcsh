import { beforeAll, expect, test } from "bun:test";
import type { AgentTool, PluginPresentation } from "@f5-sales-demo/pi-agent-core";
import { TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { Settings } from "../src/config/settings";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme } from "../src/modes/theme/theme";

beforeAll(async () => {
	await Settings.init({ inMemory: true });
	await initTheme(false, "unicode");
});

const text = (card: ToolExecutionComponent, width = 76) => Bun.stripANSI(card.render(width).join("\n"));
const ui = new TUI(new VirtualTerminal(76, 18));
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/q842xAAAAABJRU5ErkJggg==";

function readCard() {
	return new ToolExecutionComponent(
		"read",
		{ path: "fixture.txt" },
		{ showImages: false },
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

test("the disclosure exposes the retained preview and a reader link", () => {
	const card = readCard();
	const result = completion("7");
	card.updateResult(result, true);
	expect(text(card)).toContain("Show details");
	expect(text(card)).not.toContain("Retained tail");
	card.setDisclosure(true, false, "Alt+O");
	expect(text(card)).toContain("Retained tail");
	expect(text(card)).toContain("image");
	expect(text(card)).not.toContain("Full output");
	card.updateResult(result);
	expect(text(card)).toContain("Full output");
	expect(card.artifactLink?.href).toBe("artifact://7");
	expect(text(card)).not.toContain("artifact://7");
	card.setDisclosure(false, false, "Alt+O");
	expect(text(card)).not.toContain("Full output");
	expect(card.artifactLink).toBeUndefined();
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
