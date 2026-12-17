import { describe, expect, it, vi } from "bun:test";
import { Settings } from "../../src/config/settings";
import * as packagedPython from "../../src/ipy/bundled-python";
import { createTools, type ToolSession } from "../../src/tools";

function session(toolMode: "both" | "ipy-only" = "both"): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "python.backend": "one-shot", "python.toolMode": toolMode }),
	};
}

describe("packaged Python availability", () => {
	it("diagnoses missing Python when explicitly requested", async () => {
		const verify = vi.spyOn(packagedPython, "bundledOneShotPython").mockRejectedValue(Error("missing payload"));
		try {
			await expect(createTools(session("ipy-only"), ["python"])).rejects.toThrow("missing payload");
		} finally {
			verify.mockRestore();
		}
	});

	it("omits unverified Python during default registration without changing Bash availability", async () => {
		const verify = vi.spyOn(packagedPython, "bundledOneShotPython").mockRejectedValue(Error("corrupt payload"));
		try {
			const names = (await createTools(session())).map(tool => tool.name);
			expect(names).toContain("bash");
			expect(names).not.toContain("python");
		} finally {
			verify.mockRestore();
		}
	});
});
