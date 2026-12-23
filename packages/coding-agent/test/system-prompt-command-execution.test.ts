import { beforeAll, describe, expect, it } from "bun:test";
import { registerCodingAgentPromptHelpers } from "../src/config/prompt-templates";
import { buildSystemPrompt } from "../src/system-prompt";

beforeAll(() => registerCodingAgentPromptHelpers());

describe("system prompt command execution", () => {
	for (const loadingMode of ["eager", "progressive"] as const) {
		it(`routes local CLI and direct SSH through Bash in ${loadingMode} mode`, async () => {
			const systemPrompt = await buildSystemPrompt({ loadingMode, toolNames: ["bash", "read"] });
			expect(systemPrompt).toContain("or explicitly requests Bash for a task");
			expect(systemPrompt).toContain("does not require a preliminary directory listing");
			expect(systemPrompt).toContain("Wait for the answer before running a command.");
			expect(systemPrompt).toContain("explain it without executing it");
			expect(systemPrompt).toContain("any execution error or nonzero status");
			expect(systemPrompt).toContain("Use the Bash tool and the installed OpenSSH client");
			expect(systemPrompt).toContain("ssh -o BatchMode=yes user@example.com uptime");
			expect(systemPrompt).toContain("Keep OpenSSH host-key verification");
			expect(systemPrompt).toContain("names a tool that is unavailable, say which tool is unavailable");
			expect(systemPrompt).not.toContain("use Python or Bash when a specialized tool exists");
		});
	}

	it("offers managed SSH while reporting that direct OpenSSH requires Bash", async () => {
		const systemPrompt = await buildSystemPrompt({ toolNames: ["ssh", "read"], customPrompt: "Help the operator." });
		expect(systemPrompt).toContain("Use the dedicated SSH tool for a host listed in its managed configuration");
		expect(systemPrompt).toContain("If the operator requests a shell command, including direct OpenSSH");
		expect(systemPrompt).toContain("report that Bash is unavailable");
		expect(systemPrompt).not.toContain("ssh -o BatchMode=yes user@example.com uptime");
	});
});
