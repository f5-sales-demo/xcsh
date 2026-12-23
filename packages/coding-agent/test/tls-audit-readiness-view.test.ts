import { expect, test } from "bun:test";
import { type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme } from "../src/modes/theme/theme";
import { report, targets } from "./fixtures/tls-readiness-report";

test("three load balancers keep separate TLS and HTTPS evidence for all 20 authorities", async () => {
	const result = { content: [{ type: "text" as const, text: "Synthetic report" }], details: report };
	for (const [appearance, symbols, color] of [
		["dark", "unicode", true],
		["light", "ascii", true],
		["dark", "ascii", false],
	] as const) {
		await initTheme(color, symbols, false, undefined, undefined, appearance);
		const card = new ToolExecutionComponent("tls_audit", {}, {}, undefined, { requestRender() {} } as TUI);
		card.updateResult(result);
		for (const width of [49, 144, 49]) {
			card.setExpanded(false);
			const preview = card.render(width);
			const compact = preview.map(Bun.stripANSI).join("\n");
			expect(compact).toContain("Scope: Tenant example-corp");
			expect(compact).toContain("demo-app");
			for (const name of ["edge", "api", "portal"]) expect(compact).toContain(name);
			for (const status of ["HTTP 400", "HTTP 404", "Unresolved", "Pending"]) expect(compact).toContain(status);
			expect(compact).not.toContain("listener-2.regional.example.test");
			expect(compact).not.toContain("Configuration requests");
			expect(preview.every(row => visibleWidth(row) === width)).toBe(true);

			card.setExpanded(true);
			const expanded = card.render(width);
			const full = expanded.map(Bun.stripANSI).join("\n");
			for (const { endpoint } of targets) expect(full).toContain(new URL(endpoint).hostname);
			for (const field of ["TLS version", "Key agreement", "Certificate", "HTTPS response"])
				expect(full).toContain(field);
			expect(full).toContain("Configuration requests");
			expect(full).toContain("handshake evidence");
			expect(full).toContain("192.0.2.1");
			expect(expanded.every(row => visibleWidth(row) === width)).toBe(true);
		}
	}
});
