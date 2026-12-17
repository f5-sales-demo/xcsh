import { type ArgDescriptor, Args, CliUsageError, Command, formatCommandHelp } from "@f5-sales-demo/pi-utils/cli";
import { writeCliOutput } from "@f5-sales-demo/pi-utils/cli-output";
import { flagsForBlindfold } from "./blindfold-args";
export function formatBlindfoldHelp(argv: readonly string[], bin: string): string {
	const compatibility = argv[0] === "request";
	const leaf = compatibility ? argv[2] : argv[1];
	const operation =
		(
			{ "get-public-key": "public-key", "get-policy-document": "policy", encrypt: "encrypt" } as Record<
				string,
				string
			>
		)[leaf ?? ""] ?? (!compatibility ? leaf : undefined);
	if (compatibility && argv[1] && !["secrets", "-h", "--help"].includes(argv[1]))
		throw new CliUsageError("Only request secrets is supported");
	if (!operation || ["--help", "-h"].includes(operation)) {
		return `${bin} ${compatibility ? "request secrets" : "blindfold"} ${compatibility ? "get-public-key | get-policy-document | encrypt" : "public-key | policy | encrypt | certificate | create | replace | ensure"}\nUse an operation followed by --help. Authentication uses xcsh context.\n`;
	}
	if (
		!["public-key", "policy", "encrypt", "certificate", "create", "replace", "ensure"].includes(operation) ||
		(compatibility && !["get-public-key", "get-policy-document", "encrypt"].includes(leaf!))
	)
		throw new CliUsageError("Unknown Blindfold operation");
	class Help extends Command {
		static description =
			operation === "encrypt" || operation === "certificate"
				? `${operation === "encrypt" ? "Encrypt an input file or redirected stdin" : "Prepare a certificate manifest"}; paired public material files select offline operation`
				: operation === "policy"
					? "Retrieve a secret policy document; namespace/name select the policy"
					: "Native Blindfold operation";
		static flags = flagsForBlindfold(operation!, compatibility);
		static args: Record<string, ArgDescriptor> =
			operation === "encrypt"
				? { file: Args.string({ description: "Filename or -; omit for redirected stdin" }) }
				: {};
		async run() {}
	}
	return formatCommandHelp(bin, argv.slice(0, compatibility ? 3 : 2).join(" "), Help);
}

export function showBlindfoldHelp(argv: string[], bin: string): void {
	try {
		writeCliOutput(process.stdout, formatBlindfoldHelp(argv, bin));
	} catch (error) {
		writeCliOutput(process.stderr, `Error: ${error instanceof Error ? error.message : "invalid operation"}\n`);
		process.exitCode = 2;
	}
}
