/** Run installed-binary sandbox diagnostics. */
import { APP_NAME } from "@f5-sales-demo/pi-utils";
import { Command } from "@f5-sales-demo/pi-utils/cli";
import { runSandboxCheck } from "../cli/sandbox-check";
import { createSandboxCheckProgress } from "../cli/sandbox-check-progress";
import { sandboxArgs, sandboxFlags, validateSandboxInvocation } from "../cli/sandbox-spec";

export default class Sandbox extends Command {
	static description = "Verify the installed filesystem sandbox";

	static args = sandboxArgs;

	static flags = sandboxFlags;

	async run(): Promise<void> {
		const progress = createSandboxCheckProgress();
		progress?.("command entry");
		validateSandboxInvocation(this.argv, APP_NAME);
		const { flags } = await this.parse(Sandbox);
		const report = await runSandboxCheck({ json: flags.json, verbose: flags.verbose, progress });
		if (report.summary.failed > 0 || report.summary.errors > 0) process.exitCode = 1;
	}
}
