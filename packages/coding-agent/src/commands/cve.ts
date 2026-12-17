import { Args, Command, Flags } from "@f5-sales-demo/pi-utils/cli";
import { runAssessment } from "../services/waf-assessment";

export const assessmentFlags = {
	query: Flags.string({ required: true, description: "Vulnerability criteria" }),
	"snapshot-out": Flags.string({ description: "Write evidence to a new private snapshot file" }),
	"snapshot-in": Flags.string({ description: "Replay evidence from a snapshot without making requests" }),
};

export default class Cve extends Command {
	static description = "Search authoritative CVE sources without model calls";
	static args = { action: Args.string({ required: true, options: ["search"] }) };
	static flags = assessmentFlags;

	async run(): Promise<void> {
		const { flags } = await this.parse(Cve);
		const result = await runAssessment(
			{ operation: "cve search", query: flags.query!.trim() },
			{ snapshotIn: flags["snapshot-in"], snapshotOut: flags["snapshot-out"] },
		);
		process.stdout.write(`${JSON.stringify(result)}\n`);
	}
}
