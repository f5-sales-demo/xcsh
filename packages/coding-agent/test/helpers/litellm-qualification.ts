import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { liteLLMGateway } from "../../src/config/litellm-audit";

type Gateway = ReturnType<typeof liteLLMGateway>;
type Transport = "openai-responses" | "openai-completions" | "anthropic-messages";
const digest = (...values: string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

export function seedLiteLLMQualifications(
	dir: string,
	gateway: Gateway,
	ids: readonly string[],
	options?: { catalogBase?: string; transport?: Transport },
): void {
	const receipts = join(
		dir,
		"litellm-audit",
		digest(gateway.primary, gateway.catalog, gateway.messages, gateway.apiKey),
	);
	mkdirSync(receipts, { recursive: true });
	for (const id of ids) {
		writeFileSync(
			join(receipts, `${digest(id)}.json`),
			JSON.stringify({
				id,
				version: 1,
				checkedAt: Date.now(),
				base: digest(options?.catalogBase ?? gateway.catalog),
				status: "agent",
				transport: options?.transport ?? (id.startsWith("claude-") ? "anthropic-messages" : "openai-responses"),
			}),
		);
	}
}
