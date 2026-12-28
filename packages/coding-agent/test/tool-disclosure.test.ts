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

test.each([60, 77])("keeps Blindfold mismatch guidance readable at %i columns", width => {
	const card = new ToolExecutionComponent(
		"xcsh_blindfold",
		{ operation: "certificate", cert: "original-cert.pem", key: "rotated-key.pem" },
		{},
		undefined,
		ui,
		"/tmp",
		"blindfold-mismatch",
	);
	expect(text(card, width)).toContain("Preparing certificate manifest");
	card.updateResult({
		content: [{ type: "text", text: "Certificate must match exactly one leaf" }],
		details: {},
		isError: true,
	});
	for (const expanded of [false, true]) {
		card.setDisclosure(expanded, false, "Ctrl+O");
		const rendered = text(card, width).replace(/\s+/g, " ");
		expect(rendered).toContain("Blindfold operation stopped");
		expect(rendered).toContain("Supply a private key that matches exactly one leaf certificate.");
		expect(rendered).not.toContain("Arguments");
		expect(rendered).not.toContain("Details");
		expect(rendered).not.toContain("{}");
		expect(card.render(width).every(line => visibleWidth(line) <= width)).toBe(true);
	}
	expect(card.renderFoldedDetails(width)).toEqual([]);
});

test("keeps Blindfold scope and warnings visible and discloses only public evidence", () => {
	const card = new ToolExecutionComponent(
		"xcsh_blindfold",
		{ operation: "create", contextName: "fixture-internal-selector" },
		{},
		undefined,
		ui,
		"/tmp",
		"blindfold-accepted",
	);
	card.updateResult({
		content: [{ type: "text", text: "fixture-internal-result" }],
		details: {
			operation: "create",
			status: "accepted",
			target: { name: "example-tls", namespace: "example-namespace" },
			fingerprint: "a".repeat(64),
			createOutcome: { warnings: ["Confirm the TLS listener."] },
		},
	});
	expect(text(card, 60)).toContain("Certificate accepted");
	expect(text(card, 60)).toContain("TLS readiness unverified");
	expect(text(card, 60)).toContain("Confirm the TLS listener.");
	expect(text(card, 60)).toContain("Show details");
	expect(text(card, 60)).not.toContain("SHA-256 fingerprint");
	card.setDisclosure(true, false, "Ctrl+O");
	expect(text(card, 60)).toContain("SHA-256 fingerprint");
	expect(text(card, 60)).not.toContain("fixture-internal");
	expect(card.renderFoldedDetails(60).join("\n")).toContain("SHA-256 fingerprint");
	card.updateResult({
		content: [{ type: "text", text: "fixture-internal-error" }],
		details: {
			operation: "create",
			status: "error",
			createOutcome: { message: "The certificate name is already in use." },
		},
	});
	expect(text(card, 60)).toContain("Blindfold operation stopped");
	expect(text(card, 60)).toContain("The certificate name is already in use.");
	expect(text(card, 60)).not.toContain("fixture-internal");
	expect(card.renderFoldedDetails(60)).toEqual([]);
});

test("keeps both built-in help routes visible in a transcript tool call", () => {
	const routes = ["xcsh://cli/context/validate", "xcsh://cli/blindfold/certificate"];
	const card = new ToolExecutionComponent(
		"bash",
		{ command: "xcsh context validate --help && xcsh blindfold certificate --help" },
		{},
		undefined,
		ui,
		"/tmp",
		"bash-help",
	);
	card.updateResult({ content: [{ type: "text", text: "Read the built-in help." }], details: { helpRoutes: routes } });
	for (const expanded of [false, true]) {
		card.setDisclosure(expanded, false, "Ctrl+O");
		const rendered = text(card, 60);
		expect(rendered).toContain("Built-in help");
		expect(rendered).toContain("No shell command ran");
		for (const route of routes) expect(rendered).toContain(route);
		expect(rendered).not.toContain("helpRoutes");
	}
	expect(card.renderFoldedDetails(60)).toEqual([]);
});
