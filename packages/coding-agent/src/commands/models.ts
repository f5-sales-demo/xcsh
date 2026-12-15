import { readFile } from "node:fs/promises";
import { isRecord } from "@f5-sales-demo/pi-utils";
import { Args, Command, Flags } from "@f5-sales-demo/pi-utils/cli";
import { ModelRegistry } from "../config/model-registry";
import { discoverAuthStorage } from "../sdk";

async function readLifecycle(file: string): Promise<Map<string, "active" | "deprecated">> {
	const value: unknown = JSON.parse(await readFile(file, "utf8"));
	if (!isRecord(value)) throw new Error("The lifecycle file must map exact model IDs to lifecycle records");
	const entries = new Map<string, "active" | "deprecated">();
	for (const [id, entry] of Object.entries(value)) {
		if (
			!isRecord(entry) ||
			(entry.status !== "active" && entry.status !== "deprecated") ||
			typeof entry.source !== "string" ||
			!entry.source.trim()
		)
			throw new Error("Each lifecycle record needs active/deprecated status and a provider or gateway-owner source");
		entries.set(id, entry.status);
	}
	return entries;
}

export default class Models extends Command {
	static description = "Audit model quality and tool support";
	static args = { action: Args.string({ required: true, options: ["audit"] }) };
	static flags = {
		provider: Flags.string({ required: true, options: ["litellm"], description: "Provider to audit" }),
		model: Flags.string({ description: "Audit one exact catalog model ID" }),
		lifecycle: Flags.string({ description: "Private JSON file with provider or gateway-owner lifecycle evidence" }),
		json: Flags.boolean({ description: "Output JSON" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Models);
		const authStorage = await discoverAuthStorage();
		try {
			const registry = new ModelRegistry(authStorage);
			const results = await registry.auditLiteLLM({
				model: flags.model,
				lifecycle: flags.lifecycle ? await readLifecycle(flags.lifecycle) : undefined,
			});
			if (flags.json) {
				console.log(JSON.stringify({ provider: "litellm", models: results }, null, 2));
			} else {
				for (const row of results)
					console.log(
						[
							row.id,
							row.lifecycle,
							row.status === "chat" ? "Chat only" : row.status,
							row.transport,
							row.failedCheck,
						]
							.filter(Boolean)
							.join("  "),
					);
			}
		} finally {
			authStorage.close();
		}
	}
}
