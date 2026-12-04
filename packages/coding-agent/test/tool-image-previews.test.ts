import { beforeAll, describe, expect, it } from "bun:test";
import type { TUI } from "@f5-sales-demo/pi-tui";
import { Image } from "@f5-sales-demo/pi-tui/components/image";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme } from "../src/modes/theme/theme";

beforeAll(async () => {
	await initTheme();
});
describe("tool image previews", () => {
	it("shows one preview when content and details contain the same image", async () => {
		await Settings.init({ inMemory: true });
		const source = { type: "image", data: "AA==", mimeType: "image/png" };
		const tool = new ToolExecutionComponent("fixture_image", {}, { showImages: false }, undefined, {
			requestRender: () => {},
		} as unknown as TUI);
		try {
			tool.updateResult({ content: [source], details: { images: [source] } }, false);
			expect(tool.children.filter(child => child instanceof Image)).toHaveLength(1);
			expect(tool.render(60).join("\n")).toContain("Tool image 1");
		} finally {
			tool.stopAnimation();
			tool.unmount();
			_resetSettingsForTest();
		}
	});
});
