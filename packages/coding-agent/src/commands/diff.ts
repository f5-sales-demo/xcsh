import { Command } from "@f5-sales-demo/pi-utils/cli";
import { runResourceCli } from "../cli/resource-cli";
import { loginProfileFlag, manifestInputFlags } from "./resource-flags";

export default class Diff extends Command {
	static description = "Compare manifests with live resources without mutation";
	static flags = { ...manifestInputFlags, "login-profile": loginProfileFlag };

	async run(): Promise<void> {
		const { flags } = await this.parse(Diff);
		await runResourceCli({
			operation: "diff",
			filenames: flags.filename,
			namespace: flags.namespace,
			loginProfile: flags["login-profile"],
			outputFormat: flags.output as "json" | "yaml" | "table" | "wide",
			recursive: flags.recursive,
			resultFile: flags["result-file"],
		});
	}
}
