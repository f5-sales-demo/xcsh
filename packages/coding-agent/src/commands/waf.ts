import { Args, Command, Flags } from "@f5-sales-demo/pi-utils/cli";
import { runAssessment } from "../services/waf-assessment";
import { assessmentFlags } from "./cve";

export default class Waf extends Command {
	static description = "Assess configured F5 WAF coverage without model calls";
	static args = { action: Args.string({ required: true, options: ["coverage"] }) };
	static flags = {
		...assessmentFlags,
		"login-profile": Flags.string({ required: true, description: "Saved F5 login profile selector" }),
		namespace: Flags.string({ required: true, description: "F5 namespace" }),
		app: Flags.string({ required: true, description: "Application name or collection/name" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Waf);
		const result = await runAssessment(
			{
				operation: "waf coverage",
				query: flags.query!.trim(),
				scope: { context: flags["login-profile"]!, namespace: flags.namespace!, application: flags.app! },
			},
			{ snapshotIn: flags["snapshot-in"], snapshotOut: flags["snapshot-out"] },
		);
		process.stdout.write(`${JSON.stringify(result)}\n`);
	}
}
