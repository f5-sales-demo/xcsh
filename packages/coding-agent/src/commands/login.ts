import * as fs from "node:fs";
import { getProjectDir, getXCSHConfigDir } from "@f5-sales-demo/pi-utils";
import { Args, CliUsageError, Command, Flags } from "@f5-sales-demo/pi-utils/cli";
import { Settings } from "../config/settings";
import {
	CONTEXT_ACTIONS,
	type ContextAction,
	executeContextOperation,
	parseContextBundle,
} from "../services/context-operations";
import { ContextError, ContextService } from "../services/xcsh-context";

export default class Login extends Command {
	static description = "Manage saved F5 XC login profiles without menus or model inference";
	static args = {
		action: Args.string({ description: `Action (${[...CONTEXT_ACTIONS, "scim"].join(", ")})` }),
		target: Args.string({ description: "Login profile selector (create: HTTPS URL, import: file or - for stdin)" }),
		value: Args.string({ description: "Environment or SCIM action" }),
		values: Args.string({ multiple: true, description: "Environment assignments or names" }),
	};
	static flags = {
		json: Flags.boolean({ description: "Emit structured JSON" }),
		clear: Flags.boolean({ description: "Clear the saved standalone default" }),
		url: Flags.string({ description: "Replacement HTTPS tenant endpoint" }),
		"token-stdin": Flags.boolean({ description: "Read a standard API token or dedicated SCIM token from stdin" }),
		confirm: Flags.boolean({ description: "Required for deletion" }),
		overwrite: Flags.boolean({ description: "Replace conflicting saved profiles during import" }),
		"include-token": Flags.boolean({ description: "Explicitly include secrets in exported bundle" }),
	};
	async run(): Promise<void> {
		const { args, flags } = await this.parse(Login);
		const action = (args.action ?? "list") as ContextAction | "scim";
		if (action !== "scim" && !CONTEXT_ACTIONS.includes(action))
			throw new CliUsageError("Unknown login action. Run xcsh login --help.");
		if (action === "create" && (!args.target || args.value || flags.url || !flags["token-stdin"]))
			throw new CliUsageError("Use xcsh login create URL --token-stdin");
		if (flags.url !== undefined && action !== "edit") throw new CliUsageError("--url applies only to edit.");
		if (flags.confirm && action !== "delete") throw new CliUsageError("--confirm applies only to delete.");
		if (flags.clear && (action !== "default" || args.target))
			throw new CliUsageError("Use xcsh login default --clear without a selector.");
		if (!["list", "import", "export", "default"].includes(action) && !args.target)
			throw new CliUsageError(`xcsh login ${action} requires a selector`);
		if (action === "list" && args.target) throw new CliUsageError("Use xcsh login list [--json].");
		if (action === "edit" && !flags.url && !flags["token-stdin"])
			throw new CliUsageError("xcsh login edit requires --url or --token-stdin");
		if (action === "delete" && !flags.confirm) throw new CliUsageError("xcsh login delete requires --confirm");
		if (action === "import" && !args.target) throw new CliUsageError("xcsh login import requires FILE or -");
		const scimAction = args.value;
		if (action === "scim") {
			if (
				(scimAction !== "set" && scimAction !== "validate" && scimAction !== "remove") ||
				(flags["token-stdin"] ?? false) !== (scimAction === "set") ||
				flags.url !== undefined ||
				flags.confirm
			)
				throw new CliUsageError("Use xcsh login scim SELECTOR set --token-stdin, validate, or remove.");
		}
		if (flags["token-stdin"] && !["create", "edit", "scim"].includes(action))
			throw new CliUsageError("--token-stdin applies only to create, edit, or scim set");
		if (flags["include-token"] && action !== "export")
			throw new CliUsageError("--include-token applies only to export");
		if (flags.overwrite && action !== "import") throw new CliUsageError("--overwrite applies only to import");
		if (args.values?.length && action !== "env") throw new CliUsageError("Unexpected arguments");
		if (args.value && !["env", "scim"].includes(action)) throw new CliUsageError("Unexpected argument");
		let env: Record<string, string> | undefined;
		let unset: string[] | undefined;
		if (action === "env" && args.value) {
			if (args.value === "set") {
				if (!args.values?.length) throw new CliUsageError("xcsh login env SELECTOR set requires KEY=VALUE");
				env = {};
				for (const assignment of args.values) {
					const index = assignment.indexOf("=");
					if (index < 1) throw new CliUsageError("Expected KEY=VALUE");
					env[assignment.slice(0, index)] = assignment.slice(index + 1);
				}
			} else if (args.value === "unset") {
				if (!args.values?.length) throw new CliUsageError("xcsh login env SELECTOR unset requires keys");
				unset = args.values;
			} else if (args.value === "list") {
				if (args.values?.length) throw new CliUsageError("Use xcsh login env SELECTOR list [--json].");
			} else throw new CliUsageError("xcsh login env action must be list, set or unset");
		}
		try {
			let bundle: unknown;
			if (action === "import") {
				const bytes =
					args.target === "-"
						? await new Response(Bun.stdin.stream()).text()
						: fs.readFileSync(args.target!, "utf8");
				bundle = parseContextBundle(bytes);
			}
			const apiToken = flags["token-stdin"]
				? (await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, "")
				: undefined;
			if (apiToken !== undefined && (!apiToken || /[\r\n]/.test(apiToken)))
				throw new CliUsageError("Token stdin must contain one non-empty line.");
			await Settings.init({ cwd: getProjectDir(), inMemory: true });
			const service = ContextService.init(getXCSHConfigDir());
			const target =
				args.target && !["create", "import", "list", "default"].includes(action)
					? service.selectTarget(args.target)
					: undefined;
			const result =
				action === "scim"
					? await service.manageScim(target!, scimAction as "set" | "validate" | "remove", apiToken)
					: await executeContextOperation(service, {
							action,
							target,
							defaultSelector: flags.clear ? null : action === "default" ? args.target : undefined,
							apiUrl: action === "create" ? args.target : flags.url,
							apiToken,
							confirm: flags.confirm,
							includeToken: flags["include-token"],
							overwrite: flags.overwrite,
							bundle,
							env,
							unset,
						});
			if (result && typeof result === "object" && "status" in result && result.status !== "connected")
				process.exitCode = 1;
			if (flags.json || action === "export") process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			else if (Array.isArray(result))
				for (const choice of result)
					process.stdout.write(
						`${
							"selector" in choice
								? `${choice.shortSelector ?? choice.target.name} · ${choice.context.apiUrl}${choice.duplicates?.length ? ` · Duplicate credentials with ${choice.duplicates.join(", ")}` : ""}`
								: [choice.target.name, choice.file, choice.error].filter(Boolean).join(" · ")
						}\n`,
					);
			else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		} catch (error) {
			if (error instanceof CliUsageError) throw error;
			process.stderr.write(
				`Error: ${error instanceof ContextError ? error.message : "Context operation failed. Check the target, input and file permissions."}\n`,
			);
			process.exitCode = 1;
		}
	}
}

export class LoginValidateHelp extends Command {
	static description = "Check connectivity of a saved F5 login profile without switching the active login profile";
	static args = { selector: Login.args.target };
	static flags = { json: Login.flags.json };
	async run(): Promise<void> {}
}
