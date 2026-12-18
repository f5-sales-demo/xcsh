/**
 * Read CLI command handler.
 *
 * Handles `xcsh read` subcommand — emits chunk-mode read output for files,
 * and delegates URL reads through the read tool pipeline.
 */
import * as path from "node:path";
import { getXCSHConfigDir, t } from "@f5-sales-demo/pi-utils";
import { CliUsageError } from "@f5-sales-demo/pi-utils/cli";
import chalk from "chalk";
import { Settings } from "../config/settings";
import { formatChunkedRead, resolveAnchorStyle } from "../edit/modes/chunk";
import { parseInternalUrl } from "../internal-urls/parse";
import { InternalUrlRouter } from "../internal-urls/router";
import { InternalDocsProtocolHandler } from "../internal-urls/xcsh-protocol";
import { getLanguageFromPath } from "../modes/theme/theme";
import type { ToolSession } from "../tools";
import { parseReadUrlTarget } from "../tools/fetch";
import { ReadTool } from "../tools/read";

export interface ReadCommandArgs {
	path: string;
	sel?: string;
	context?: string;
}

function createCliReadSession(cwd: string, settings: Settings): ToolSession {
	const internalRouter = new InternalUrlRouter();
	internalRouter.register(new InternalDocsProtocolHandler());
	return {
		internalRouter,
		cwd,
		hasUI: false,
		hasEditTool: true,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
	};
}

export async function runReadCommand(cmd: ReadCommandArgs): Promise<void> {
	const cwd = process.cwd();
	const parsedUrlTarget = parseReadUrlTarget(cmd.path, cmd.sel);
	const location = parsedUrlTarget?.path ?? cmd.path;
	const internal = /^xcsh:\/\//i.test(location) ? parseInternalUrl(location) : undefined;
	const isInventory =
		internal?.hostname === "api-catalog" &&
		/^\/namespace-inventory\/?$/.test(internal.rawPathname ?? internal.pathname);
	if (cmd.context !== undefined && !isInventory)
		throw new CliUsageError("--context applies to XC namespace inventory reads.");
	if (parsedUrlTarget || internal) {
		const settings = await Settings.init({ cwd });
		if (isInventory) {
			const { ContextService } = await import("../services/xcsh-context");
			await ContextService.init(getXCSHConfigDir()).activateSavedSelection(cwd, cmd.context);
		}
		const tool = new ReadTool(createCliReadSession(cwd, settings));
		const result = await tool.execute("cli-read", { path: cmd.path, sel: cmd.sel });
		const text = result.content.find((content): content is { type: "text"; text: string } => content.type === "text");
		await new Promise<void>((resolve, reject) => {
			process.stdout.write(`${text?.text ?? ""}\n`, error => (error ? reject(error) : resolve()));
		});
		return;
	}

	const filePath = path.resolve(cmd.path);
	const file = Bun.file(filePath);
	if (!(await file.exists())) {
		console.error(chalk.red(t("read.errors.fileNotFound", { path: cmd.path })));
		process.exit(1);
	}

	const readPath = cmd.sel ? `${filePath}:${cmd.sel}` : filePath;
	const language = getLanguageFromPath(filePath);

	try {
		const result = await formatChunkedRead({
			filePath,
			readPath,
			cwd,
			language,
			anchorStyle: resolveAnchorStyle(),
		});
		console.log(result.text);
	} catch (err) {
		console.error(chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`));
		process.exit(1);
	}
}
