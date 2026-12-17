import { describe, expect, it } from "bun:test";
import { Settings } from "../../src/config/settings";
import { createTools, type ToolSession } from "../../src/tools";

function createSession(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"lsp.formatOnWrite": true,
			"bashInterceptor.enabled": true,
			"python.toolMode": "bash-only",
		}),
		...overrides,
	};
}

describe("Python tool mode", () => {
	it("does not silently substitute Bash when Python is explicitly disabled", async () => {
		await expect(createTools(createSession(), ["python"])).rejects.toThrow("python.toolMode");
		expect((await createTools(createSession(), ["bash"])).map(tool => tool.name)).toEqual(["bash"]);
	});
});
