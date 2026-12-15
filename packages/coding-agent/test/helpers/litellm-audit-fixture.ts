import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { liteLLMGateway } from "../../src/config/litellm-audit";

export function seedLiteLLMAudit(
	dir: string,
	primary: string,
	apiKey: string,
	models: Record<string, "openai-responses" | "openai-completions" | "anthropic-messages">,
	options?: { catalog?: string; actualCatalog?: string },
): void {
	const gateway = liteLLMGateway(primary, apiKey, options);
	const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
	const scope = join(dir, "litellm-audit", hash(gateway.primary, gateway.catalog, gateway.messages, apiKey));
	mkdirSync(scope, { recursive: true });
	for (const [id, transport] of Object.entries(models)) {
		writeFileSync(
			join(scope, `${hash(id)}.json`),
			JSON.stringify({
				id,
				version: 1,
				checkedAt: Date.now(),
				base: hash(options?.actualCatalog ?? gateway.catalog),
				status: "agent",
				transport,
			}),
		);
	}
}
