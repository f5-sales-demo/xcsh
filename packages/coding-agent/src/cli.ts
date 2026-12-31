#!/usr/bin/env bun
import { assertSourceDevelopmentAllowed } from "../../../scripts/managed-mac-development";

assertSourceDevelopmentAllowed("CLI source execution");

// Resolve the workspace and native imports only after checking the host.
const [
	{ APP_NAME, initI18n, MIN_BUN_VERSION, registerLocales, t, VERSION },
	{ CliUsageError, run },
	{ installCliOutputHandlers, writeCliOutput },
	{ commands },
	{ validateInlineFlagSyntax },
	{ findPrefixedCommand, launchFlagScopeMessage },
	{ locales },
] = await Promise.all([
	import("@f5-sales-demo/pi-utils"),
	import("@f5-sales-demo/pi-utils/cli"),
	import("@f5-sales-demo/pi-utils/cli-output"),
	import("./cli/built-in-commands"),
	import("./cli/flag-spec"),
	import("./cli/root-command-routing"),
	import("./locales/index"),
]);

installCliOutputHandlers();

registerLocales(locales);
initI18n();

function parseSemver(version: string): [number, number, number] {
	function toint(value: string): number {
		const int = Number.parseInt(value, 10);
		if (Number.isNaN(int) || !Number.isFinite(int)) return 0;
		return int;
	}
	const [majorRaw, minorRaw, patchRaw] = version.split(".").map(toint);
	return [majorRaw, minorRaw, patchRaw];
}

function isAtLeastBunVersion(minimum: string): boolean {
	const ver = parseSemver(Bun.version);
	const min = parseSemver(minimum);
	for (let i = 0; i < 3; i++) {
		if (ver[i] !== min[i]) {
			return ver[i] > min[i];
		}
	}
	return true;
}

if (typeof Bun.JSONL?.parseChunk !== "function" || !isAtLeastBunVersion(MIN_BUN_VERSION)) {
	process.stderr.write(
		`${t("cli.errors.bunVersion", { minVersion: MIN_BUN_VERSION, currentVersion: Bun.version })}\n`,
	);
	process.exit(1);
}

// Detect known Bun errata that cause TUI crashes (e.g. Bun.stringWidth mishandling OSC sequences).
if (Bun.stringWidth("\x1b[0m\x1b]8;;\x07") !== 0) {
	process.stderr.write(`${t("cli.errors.bunErrata", { version: Bun.version })}\n`);
	process.exit(1);
}

process.title = APP_NAME;

async function showHelp(config: import("@f5-sales-demo/pi-utils/cli").CliConfig): Promise<void> {
	const { formatXcshRootHelp } = await import("./cli/built-in-help");
	writeCliOutput(process.stdout, await formatXcshRootHelp(config));
}

/**
 * Determine whether argv[0] is a known subcommand name.
 * If not, the entire argv is treated as args to the default "launch" command.
 */
function isSubcommand(first: string | undefined): boolean {
	if (!first || first.startsWith("-") || first.startsWith("@")) return false;
	return commands.some(e => e.name === first || e.aliases?.includes(first));
}

function requestsHelp(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === "--") return false;
		if (arg === "--help" || arg === "-h") return true;
	}
	return false;
}

/** Run the CLI with the given argv (no `process.argv` prefix). */
export function runCli(argv: string[]): Promise<void> {
	// Keep retired command spellings from falling through to the implicit prompt.
	if (argv[0] === "login" || argv[0] === "logout") {
		writeCliOutput(process.stderr, "Error: Manage model providers with xcsh models.\n");
		process.exitCode = 2;
		return Promise.resolve();
	}
	if (argv[0] === "models" && requestsHelp(argv.slice(1))) {
		return import("./commands/models").then(m => {
			const action = argv[1]?.startsWith("-") ? undefined : argv[1];
			const output = m.formatModelsHelp(APP_NAME, action);
			writeCliOutput(process.stdout, `${output || m.formatModelsHelp(APP_NAME)}\n`);
		});
	}
	if (argv[0] === "context" && argv[1] === "validate" && requestsHelp(argv.slice(2))) {
		return import("./cli/built-in-help").then(async m => {
			writeCliOutput(process.stdout, await m.getBuiltInHelp(["context", "validate"]));
		});
	}
	if (["blindfold", "request"].includes(argv[0] ?? "")) {
		if (requestsHelp(argv.slice(1)))
			return import("./commands/blindfold-help").then(m => m.showBlindfoldHelp(argv, APP_NAME));
		return import("./commands/blindfold")
			.then(m => m.runBlindfold(argv.slice(1), argv[0] === "request"))
			.catch(error => {
				if (!(error instanceof CliUsageError)) throw error;
				writeCliOutput(process.stderr, `Error: ${error.message}\n`);
				process.exitCode = 2;
			});
	}
	// --help and --version are handled by run() directly, don't rewrite those.
	// Everything else that isn't a known subcommand routes to "launch".
	// Keeping this routing boundary explicit makes the CLI fallback easy to audit.
	const first = argv[0];
	if (!isSubcommand(first)) {
		try {
			validateInlineFlagSyntax(argv);
		} catch (error) {
			if (!(error instanceof CliUsageError)) throw error;
			process.stderr.write(`Error: ${error.message}\n`);
			process.exitCode = 2;
			return Promise.resolve();
		}
	}
	const prefixedCommand = findPrefixedCommand(argv, token => isSubcommand(token));
	if (
		prefixedCommand !== undefined &&
		!prefixedCommand.prefixFlags.some(flag => flag === "help" || flag === "version")
	) {
		if (prefixedCommand.command === "resume") {
			const prefix = argv.slice(0, argv.length - prefixedCommand.commandArgs.length - 1);
			return run({
				bin: APP_NAME,
				version: VERSION,
				argv: ["resume", ...prefix, ...prefixedCommand.commandArgs],
				commands,
				help: showHelp,
			});
		}
		if (requestsHelp(prefixedCommand.commandArgs)) {
			return run({
				bin: APP_NAME,
				version: VERSION,
				argv: [prefixedCommand.command, ...prefixedCommand.commandArgs],
				commands,
				help: showHelp,
			});
		}
		process.stderr.write(
			`Error: ${launchFlagScopeMessage(
				prefixedCommand.prefixFlags,
				prefixedCommand.command,
				prefixedCommand.commandArgs,
				APP_NAME,
			)}\n`,
		);
		process.exitCode = 2;
		return Promise.resolve();
	}
	const runArgv =
		// Chrome launches the native-messaging host with the calling extension's
		// origin (chrome-extension://…/) as the first arg. Route that to the
		// `chrome-host` relay — a safety net if a manifest `path` points straight at
		// the binary instead of the launcher wrapper.
		first?.startsWith("chrome-extension://")
			? ["chrome-host", ...argv]
			: first === "--help" || first === "-h" || first === "--version" || first === "-v" || first === "help"
				? argv
				: isSubcommand(first)
					? argv
					: ["launch", ...argv];
	return run({ bin: APP_NAME, version: VERSION, argv: runArgv, commands, help: showHelp });
}

if (process.env.XCSH_SMOKE_TEST_SPECS === "1") {
	const specMod = require("./internal-urls/api-spec-index.generated") as { API_SPEC_INDEX?: { domains?: unknown[] } };
	const catalogMod = require("./internal-urls/api-catalog-index.generated") as {
		API_CATALOG_CATEGORY_SUMMARIES?: unknown[];
	};
	const domainCount = specMod.API_SPEC_INDEX?.domains?.length ?? 0;
	const categoryCount = catalogMod.API_CATALOG_CATEGORY_SUMMARIES?.length ?? 0;
	console.log(`api-specs: ${domainCount} domains, ${categoryCount} categories`);
	process.exit(domainCount > 0 && categoryCount > 0 ? 0 : 1);
}

if (process.env.XCSH_SMOKE_TEST_QMD === "1") {
	try {
		const { runQmdSmoke } = await import("./qmd-smoke");
		process.stdout.write(`${await runQmdSmoke()}\n`);
		process.exit(0);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}

if (process.env.XCSH_MEASURE_CORPUS_REQUESTS) {
	try {
		const { runCorpusMeasurement } = await import("./corpus-measurement");
		process.stdout.write(`${await runCorpusMeasurement(process.env.XCSH_MEASURE_CORPUS_REQUESTS)}\n`);
		process.exit(0);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}

if (process.env.XCSH_MEASURE_DOCUMENTATION_REQUESTS) {
	try {
		const { runDocumentationMeasurement } = await import("./documentation-measurement");
		process.stdout.write(`${await runDocumentationMeasurement(process.env.XCSH_MEASURE_DOCUMENTATION_REQUESTS)}\n`);
		process.exit(0);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}

if (process.env.XCSH_MEASURE_TERRAFORM_REQUESTS) {
	try {
		const { runTerraformMeasurement } = await import("./terraform-measurement");
		process.stdout.write(`${await runTerraformMeasurement(process.env.XCSH_MEASURE_TERRAFORM_REQUESTS)}\n`);
		process.exit(0);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}

if (process.env.XCSH_SMOKE_TEST_TERRAFORM_DOCUMENTATION === "1") {
	try {
		const { runTerraformDocumentationSmoke } = await import("./terraform-documentation-smoke");
		process.stdout.write(`${await runTerraformDocumentationSmoke()}\n`);
		process.exit(0);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
}

if (process.env.XCSH_CLOUDSTATUS_BENCHMARK === "1" && process.argv[2] === "--cloudstatus-benchmark") {
	const { runCloudstatusBenchmark } = await import("./commands/cloudstatus-benchmark");
	await runCloudstatusBenchmark();
} else {
	await runCli(process.argv.slice(2));
}
