/**
 * Setup CLI command handler.
 *
 * Handles `xcsh setup <component>` to install dependencies for optional features.
 */
import * as path from "node:path";
import { APP_NAME } from "@f5-sales-demo/pi-utils";
import { $ } from "bun";
import chalk from "chalk";
import { Settings } from "../config/settings";
import { bundledJupyterPython, bundledOneShotPython, pythonBackend } from "../ipy/bundled-python";
import { theme } from "../modes/theme/theme";

export type SetupComponent = "python" | "stt" | "litellm";

export interface SetupCommandArgs {
	component: SetupComponent;
	flags: {
		json?: boolean;
		check?: boolean;
	};
}

const VALID_COMPONENTS: SetupComponent[] = ["python", "stt", "litellm"];

/**
 * Parse setup subcommand arguments.
 * Returns undefined if not a setup command.
 */
export function parseSetupArgs(args: string[]): SetupCommandArgs | undefined {
	if (args.length === 0 || args[0] !== "setup") {
		return undefined;
	}

	if (args.length < 2) {
		console.error(chalk.red(`Usage: ${APP_NAME} setup <component>`));
		console.error(`Valid components: ${VALID_COMPONENTS.join(", ")}`);
		process.exit(1);
	}

	const component = args[1];
	if (!VALID_COMPONENTS.includes(component as SetupComponent)) {
		console.error(chalk.red(`Unknown component: ${component}`));
		console.error(`Valid components: ${VALID_COMPONENTS.join(", ")}`);
		process.exit(1);
	}

	const flags: SetupCommandArgs["flags"] = {};
	for (let i = 2; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--json") {
			flags.json = true;
		} else if (arg === "--check" || arg === "-c") {
			flags.check = true;
		}
	}

	return {
		component: component as SetupComponent,
		flags,
	};
}

/**
 * Run the setup command.
 */
export async function runSetupCommand(cmd: SetupCommandArgs): Promise<void> {
	switch (cmd.component) {
		case "python":
			await handlePythonSetup(cmd.flags);
			break;
		case "stt":
			await handleSttSetup(cmd.flags);
			break;
		case "litellm":
			await handleLiteLLMSetup(cmd.flags);
			break;
	}
}

async function handlePythonSetup(flags: { json?: boolean }): Promise<void> {
	const backend = pythonBackend((await Settings.init()).get("python.backend"));
	try {
		const pythonPath =
			backend === "jupyter" ? await bundledJupyterPython() : (await bundledOneShotPython()).executable;
		if (flags.json) console.log(JSON.stringify({ available: true, backend, pythonPath }));
		else console.log(`Python ${backend} is available: ${pythonPath}`);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		if (flags.json) console.log(JSON.stringify({ available: false, backend, reason }));
		else console.error(reason);
		process.exitCode = 1;
	}
}

async function handleSttSetup(flags: { json?: boolean; check?: boolean }): Promise<void> {
	const { checkDependencies, formatDependencyStatus } = await import("../stt/setup");
	const status = await checkDependencies();

	if (flags.json) {
		console.log(JSON.stringify(status, null, 2));
		if (!status.recorder.available || !status.python.available || !status.whisper.available) process.exit(1);
		return;
	}

	console.log(formatDependencyStatus(status));

	if (status.recorder.available && status.python.available && status.whisper.available) {
		console.log(chalk.green(`\n${theme.status.success} Speech-to-text is ready`));
		return;
	}

	if (flags.check) {
		process.exit(1);
	}

	if (!status.python.available) {
		console.error(chalk.red(`\n${theme.status.error} Python not found`));
		console.error(chalk.dim("Install Python 3.8+ and ensure it's in your PATH"));
		process.exit(1);
	}

	if (!status.recorder.available) {
		console.error(chalk.yellow(`\n${theme.status.warning} No recording tool found`));
		console.error(chalk.dim(status.recorder.installHint));
	}

	if (!status.whisper.available) {
		console.log(chalk.dim(`\nInstalling openai-whisper...`));
		const { resolvePython } = await import("../stt/transcriber");
		const pythonCmd = resolvePython()!;
		const result = await $`${pythonCmd} -m pip install -q openai-whisper`.nothrow();
		if (result.exitCode !== 0) {
			console.error(chalk.red(`\n${theme.status.error} Failed to install openai-whisper`));
			console.error(chalk.dim("Try manually: pip install openai-whisper"));
			process.exit(1);
		}
	}

	const recheck = await checkDependencies();
	if (recheck.recorder.available && recheck.python.available && recheck.whisper.available) {
		console.log(chalk.green(`\n${theme.status.success} Speech-to-text is ready`));
	} else {
		console.error(chalk.red(`\n${theme.status.error} Setup incomplete`));
		console.log(formatDependencyStatus(recheck));
		process.exit(1);
	}
}

/**
 * Print setup command help.
 */
export function printSetupHelp(): void {
	console.log(`${chalk.bold(`${APP_NAME} setup`)} - Install dependencies for optional features

${chalk.bold("Usage:")}
  ${APP_NAME} setup <component> [options]

${chalk.bold("Components:")}
  python    Verify the packaged Python backend
  stt       Install speech-to-text dependencies (openai-whisper, recording tools)

${chalk.bold("Options:")}
  -c, --check   Check if dependencies are installed without installing
  --json        Output status as JSON

${chalk.bold("Examples:")}
  ${APP_NAME} setup python           Verify packaged Python execution
  ${APP_NAME} setup stt              Install speech-to-text dependencies
  ${APP_NAME} setup stt --check      Check if STT dependencies are available
  ${APP_NAME} setup python --check   Check if Python execution is available
  ${APP_NAME} setup litellm          Configure LiteLLM proxy (auto-detects env vars)
  ${APP_NAME} setup litellm --check  Validate LiteLLM configuration
`);
}

// ---------------------------------------------------------------------------
// LiteLLM Setup
// ---------------------------------------------------------------------------

async function handleLiteLLMSetup(flags: { json?: boolean; check?: boolean }): Promise<void> {
	const { hasLiteLLMEnv, validateModelsConfig, autoFixModelsConfig, tryAutoConfigLiteLLM } = await import(
		"../config/auto-config"
	);
	const { getAgentDir } = await import("@f5-sales-demo/pi-utils");

	const modelsPath = path.join(getAgentDir(), "models.yml");

	// Check mode: validate existing config
	if (flags.check) {
		const result = validateModelsConfig(modelsPath);
		if (flags.json) {
			console.log(JSON.stringify(result, null, 2));
			if (!result.valid) process.exit(1);
			return;
		}

		if (result.valid && result.warnings.length === 0) {
			console.log(chalk.green(`${theme.status.success} LiteLLM configuration is valid`));
			console.log(chalk.dim(`  Config: ${modelsPath}`));
		} else if (result.valid && result.warnings.length > 0) {
			console.log(chalk.yellow(`${theme.status.warning} LiteLLM configuration has warnings:`));
			for (const w of result.warnings) {
				console.log(chalk.yellow(`  - ${w}`));
			}
			if (result.fixable) {
				console.log(chalk.dim(`  Run '${APP_NAME} setup litellm' to fix`));
			}
		} else {
			console.log(chalk.red(`${theme.status.error} LiteLLM configuration has errors:`));
			for (const e of result.errors) {
				console.log(chalk.red(`  - ${e}`));
			}
			if (result.fixable) {
				console.log(chalk.dim(`  Run '${APP_NAME} setup litellm' to fix`));
			}
			process.exit(1);
		}

		// Also check env vars
		if (!hasLiteLLMEnv()) {
			console.log(
				chalk.yellow(`${theme.status.warning} LITELLM_BASE_URL or LITELLM_API_KEY not set in environment`),
			);
		} else {
			console.log(chalk.green(`${theme.status.success} LiteLLM environment variables detected`));
		}
		return;
	}

	// Setup mode: generate or fix config
	if (!hasLiteLLMEnv()) {
		console.error(chalk.red(`${theme.status.error} Required environment variables not set:`));
		console.error(chalk.red("  LITELLM_BASE_URL — LiteLLM proxy URL (e.g. https://your-proxy.example.com)"));
		console.error(chalk.red("  LITELLM_API_KEY  — API key for the LiteLLM proxy"));
		console.error("");
		console.error(chalk.dim("Set these in your shell profile (.zshrc, .bashrc) or a .env file."));
		process.exit(1);
	}

	// Check if config already exists and is valid
	const validation = validateModelsConfig(modelsPath);
	if (validation.valid && validation.warnings.length === 0) {
		console.log(chalk.green(`${theme.status.success} LiteLLM configuration already valid`));
		console.log(chalk.dim(`  Config: ${modelsPath}`));
		return;
	}

	// Generate or fix
	if (validation.errors.length > 0 || !require("node:fs").existsSync(modelsPath)) {
		if (tryAutoConfigLiteLLM(modelsPath)) {
			console.log(chalk.green(`${theme.status.success} LiteLLM configuration generated`));
			console.log(chalk.dim(`  Config: ${modelsPath}`));
		} else {
			console.error(chalk.red(`${theme.status.error} Failed to generate LiteLLM configuration`));
			process.exit(1);
		}
	} else if (validation.fixable) {
		const fix = autoFixModelsConfig(modelsPath);
		if (fix.fixed) {
			console.log(chalk.green(`${theme.status.success} LiteLLM configuration updated`));
			for (const change of fix.changes) {
				console.log(chalk.dim(`  - ${change}`));
			}
		} else {
			console.error(chalk.red(`${theme.status.error} Failed to fix LiteLLM configuration`));
			for (const change of fix.changes) {
				console.error(chalk.red(`  - ${change}`));
			}
			process.exit(1);
		}
	}
}
