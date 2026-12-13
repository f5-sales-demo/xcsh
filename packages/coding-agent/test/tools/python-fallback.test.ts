import { describe, expect, it, vi } from "bun:test";
import { type SettingPath, Settings } from "../../src/config/settings";
import * as pythonKernelModule from "../../src/ipy/kernel";
import { createTools, type ToolSession } from "../../src/tools";

function createTestSession(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		...overrides,
	};
}

function createSettingsWithOverrides(overrides: Partial<Record<SettingPath, unknown>> = {}): Settings {
	return Settings.isolated({
		"lsp.formatOnWrite": true,
		"bashInterceptor.enabled": true,
		...overrides,
	});
}

describe("createTools python fallback", () => {
	it("falls back to Bash when the caller explicitly requests preflight", async () => {
		const availabilitySpy = vi
			.spyOn(pythonKernelModule, "checkPythonKernelAvailability")
			.mockResolvedValue({ ok: false, reason: "unavailable" });

		const session = createTestSession({
			forcePythonWarmup: true,
			settings: createSettingsWithOverrides({
				"python.toolMode": "ipy-only",
				"python.kernelMode": "session",
			}),
		});

		const tools = await createTools(session, ["python"]);
		const names = tools.map(tool => tool.name).sort();

		expect(names).toEqual(["bash"]);

		availabilitySpy.mockRestore();
	});

	it("registers both tools without preflight when both are configured", async () => {
		const availabilitySpy = vi
			.spyOn(pythonKernelModule, "checkPythonKernelAvailability")
			.mockResolvedValue({ ok: false, reason: "unavailable" });

		const session = createTestSession({
			settings: createSettingsWithOverrides({
				"python.toolMode": "both",
				"python.kernelMode": "session",
			}),
		});

		const tools = await createTools(session);
		const names = tools.map(tool => tool.name);

		expect(names).toContain("bash");
		expect(names).toContain("python");
		expect(availabilitySpy).not.toHaveBeenCalled();

		availabilitySpy.mockRestore();
	});
});
