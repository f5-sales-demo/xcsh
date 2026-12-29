/**
 * Inspect or arrange the Chrome session xcsh drives for console automation.
 */
import { getXCSHConfigDir, postmortem } from "@f5-sales-demo/pi-utils";
import { Args, CliUsageError, Command, Flags } from "@f5-sales-demo/pi-utils/cli";
import { writeCliOutput } from "@f5-sales-demo/pi-utils/cli-output";
import { type ChromeAction, runChromeCommand } from "../cli/chrome-cli";
import { Settings, settings } from "../config/settings";

const ACTIONS = ["status", "relaunch", "setup", "install-host", "recycle", "verify"] as const;

export default class Chrome extends Command {
	static description = "Inspect or arrange the Chrome session xcsh drives for console automation";

	static args = {
		action: Args.string({
			description: "status | relaunch | setup | verify",
			required: false,
			options: [...ACTIONS],
		}),
		scenario: Args.string({ description: "JSON scenario file for verify", required: false }),
	};
	static flags = {
		json: Flags.boolean({ description: "Emit the deployment verification report as JSON" }),
	};

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Chrome);
		if (args.action === "verify") {
			if (!args.scenario || !flags.json) throw new CliUsageError("Use xcsh chrome verify <scenario.json> --json.");
			await runVerification(args.scenario);
			return;
		}
		if (args.scenario || flags.json) throw new CliUsageError("The scenario file and --json apply to chrome verify.");
		const action = (args.action ?? "status") as ChromeAction;
		await Settings.init();
		// eslint-disable-next-line no-console
		console.log(await runChromeCommand(action, settings));
	}
}

async function runVerification(filename: string): Promise<void> {
	const { loadChromeDeployment, verifyChromeDeployment } = await import("../services/chrome-diagnostics/verify");
	const controller = new AbortController();
	const stop = postmortem.interceptSignal(postmortem.Reason.SIGINT, () => {
		controller.abort();
		return true;
	});
	let context: import("../services/xcsh-context").ContextService | undefined;
	try {
		const input = await loadChromeDeployment(filename, controller.signal);
		const binding = input.scenario.xc;
		if (binding) {
			await Settings.init({ cwd: process.cwd(), inMemory: true });
			const { ContextService } = await import("../services/xcsh-context");
			context = ContextService.init(getXCSHConfigDir());
			try {
				await context.activateSavedSelection(process.cwd(), binding.context);
				context.setNamespace(binding.namespace, { restored: true });
			} catch {
				// The browser can report its own observations when the XC selection is unavailable.
				context.stopRevalidation();
				context = undefined;
			}
		}
		const report = await verifyChromeDeployment(input, context ? settings : undefined, controller.signal);
		writeCliOutput(process.stdout, `${JSON.stringify(report, null, 2)}\n`);
		if (!report.accepted) process.exitCode = controller.signal.aborted ? 130 : 1;
	} catch (error) {
		const message = controller.signal.aborted
			? "Verification cancelled."
			: error instanceof Error && error.message.startsWith("ENOENT")
				? "Chrome verification input was not found."
				: error instanceof Error && error.message.startsWith("Chrome")
					? error.message
					: "Invalid Chrome verification input.";
		writeCliOutput(process.stderr, `${message}\n`);
		process.exitCode = controller.signal.aborted ? 130 : 2;
	} finally {
		context?.stopRevalidation();
		stop();
	}
}
