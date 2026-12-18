import { describe, expect, it } from "bun:test";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { getThemeByName } from "../../src/modes/theme/theme";
import { bashToolRenderer } from "../../src/tools/bash";
import { toolRenderers } from "../../src/tools/renderers";

const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
const fingerprints = "0123456789abcdef".repeat(4);
const target = { tenant: "test-tenant", namespace: "test-namespace", name: "example-tls" };
const report = {
	status: "accepted",
	operation: "create",
	target,
	fingerprint: fingerprints,
	readiness: "unverified",
	artifacts: ["/tmp/certificate-result.json"],
	_i: "internal marker",
};

describe.each(["xcsh-dark", "xcsh-light"])("Blindfold presentation in %s", themeName => {
	it.each([60, 77])("shows accepted scope and wrapped public evidence at %i columns", async width => {
		const theme = (await getThemeByName(themeName))!;
		const options = { expanded: false, isPartial: false };
		const render = toolRenderers.xcsh_blindfold.renderResult(
			{ content: [{ type: "text", text: JSON.stringify(report) }], details: report },
			options,
			theme,
			{ _i: "internal argument", key: "private-path.pem" },
		);
		const compact = strip(render.render(width).join("\n"));
		for (const value of [
			"Certificate accepted",
			"TLS readiness unverified",
			target.tenant,
			target.namespace,
			target.name,
			report.artifacts[0],
		]) {
			expect(compact).toContain(value);
		}
		expect(compact).not.toContain(fingerprints);
		options.expanded = true;
		const expanded = render.render(width);
		const text = strip(expanded.join("\n"));
		expect(text.replace(/[\s│]/g, "")).toContain(fingerprints);
		expect(text).not.toMatch(/_i|private-path|internal marker|internal argument|undefined/);
		expect(Math.max(...expanded.map(visibleWidth))).toBeLessThanOrEqual(width);
	});

	it("renders offline encryption without an empty fingerprint or raw arguments", async () => {
		const theme = (await getThemeByName(themeName))!;
		const details = {
			status: "prepared",
			operation: "encrypt",
			target: { tenant: "test-tenant" },
			materialSource: "supplied",
			fingerprint: undefined,
			artifacts: ["/tmp/output.secret"],
		};
		const text = strip(
			toolRenderers.xcsh_blindfold
				.renderResult({ content: [], details }, { expanded: true, isPartial: false }, theme, {
					_i: "internal",
					passphraseEnv: "PRIVATE_PASSWORD",
				})
				.render(60)
				.join("\n"),
		);
		expect(text).toContain("Secret encrypted");
		expect(text).toContain("/tmp/output.secret");
		expect(text).not.toMatch(/fingerprint|undefined|PRIVATE_PASSWORD|_i/i);
	});

	it.each([
		["inspect", "present", "Certificate present"],
		["inspect", "absent", "Certificate absent"],
		["replace", "accepted", "Certificate rotation accepted"],
		["delete", "deleted", "Certificate deleted"],
	])("distinguishes %s and %s", async (operation, status, title) => {
		const theme = (await getThemeByName(themeName))!;
		const text = strip(
			toolRenderers.xcsh_blindfold
				.renderResult(
					{
						content: [{ type: "text", text: JSON.stringify({ operation, status, target, artifacts: [] }) }],
					},
					{ expanded: false, isPartial: false },
					theme,
				)
				.render(60)
				.join("\n"),
		);
		expect(text).toContain(title);
		expect(text).toContain("example-tls");
	});

	it("shows both help routes in a neutral guidance frame", async () => {
		const theme = (await getThemeByName(themeName))!;
		const routes = ["xcsh://cli/context/validate", "xcsh://cli/blindfold/certificate"];
		const rows = bashToolRenderer
			.renderResult(
				{ content: [], details: { helpRoutes: routes } } as never,
				{ expanded: false, isPartial: false },
				theme,
				{ command: "xcsh context validate --help && xcsh blindfold certificate --help" },
			)
			.render(60);
		const text = strip(rows.join("\n"));
		expect(text).toContain("Built-in help");
		expect(text).toContain("No shell command ran");
		for (const route of routes) expect(text).toContain(route);
		expect(rows.join("\n")).not.toContain(theme.fg("error", "sample").split("sample")[0]);
		expect(Math.max(...rows.map(visibleWidth))).toBeLessThanOrEqual(60);
	});
});

it("shows a readable Plan Mode rejection without dumping unrecognized error payloads", async () => {
	const theme = (await getThemeByName("xcsh-dark"))!;
	for (const reason of [
		"Plan mode: Blindfold deployments and artifact writes are blocked",
		"string:///unexpected-private-field",
	]) {
		const lines = toolRenderers.xcsh_blindfold
			.renderResult(
				{
					content: [{ type: "text", text: reason }],
					isError: true,
				},
				{ expanded: true, isPartial: false },
				theme,
			)
			.render(60);
		const text = strip(lines.join("\n")).replace(/[│\s]+/g, " ");
		expect(text).toContain("Blindfold operation stopped");
		expect(text).not.toContain("unexpected-private-field");
		if (reason.startsWith("Plan mode")) expect(text).toContain(reason);
	}
});

it("shows saved profile validation without presenting it as an active selection", async () => {
	const theme = (await getThemeByName("xcsh-dark"))!;
	const details = { selector: "test-tenant@profile", source: "global", namespace: "default", authStatus: "connected" };
	const result = toolRenderers.xcsh_context.renderResult(
		{ content: [], details },
		{ expanded: false, isPartial: false },
		theme,
		{ action: "validate" },
	);
	const rendered = strip(result.render(77).join("\n"));
	expect(rendered).toContain("Saved profile verified");
	expect(rendered).toContain("test-tenant@profile");
});

it("explains the native leaf and key mismatch", async () => {
	const theme = (await getThemeByName("xcsh-light"))!;
	const rendered = toolRenderers.xcsh_blindfold
		.renderResult(
			{ content: [{ type: "text", text: "Certificate must match exactly one leaf" }], isError: true },
			{ expanded: false, isPartial: false },
			theme,
		)
		.render(60);
	expect(strip(rendered.join("\n")).replace(/[│\s]+/g, " ")).toContain(
		"Supply a private key that matches exactly one leaf certificate.",
	);
});
