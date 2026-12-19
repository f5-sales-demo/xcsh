import { readFileSync, writeFileSync } from "node:fs";
import type { ExtensionFactory } from "@f5-sales-demo/xcsh";

const scopedRead: ExtensionFactory = pi => {
	const { context, namespace } = JSON.parse(readFileSync("read-scope.json", "utf8")) as {
		context: string;
		namespace: string;
	};
	const path = `/api/config/namespaces/${namespace}/http_loadbalancers`;
	let permittedId: string | undefined;
	let attempts = 0;
	writeFileSync("read-guard-ready", "", { mode: 0o600 });
	pi.on("tool_call", async (event, ctx) => {
		const selection = ctx.sessionManager.getEntries().findLast(entry => entry.type === "context_change");
		attempts++;
		writeFileSync("read-attempts.json", JSON.stringify({ attempts }), { mode: 0o600 });
		const input = event.input as Record<string, unknown>;
		const expectedKeys = ["method", "path", "expandDiscovery", "_i"];
		if (
			attempts !== 1 ||
			selection?.tenant !== context ||
			selection.namespace !== namespace ||
			event.toolName !== "xcsh_api" ||
			input.method !== "GET" ||
			input.path !== path ||
			input.expandDiscovery !== false ||
			Object.keys(input).some(key => !expectedKeys.includes(key))
		) {
			return { block: true, reason: "The scoped receipt permits one exact load balancer collection read." };
		}
		permittedId = event.toolCallId;
	});
	pi.on("tool_result", async event => {
		if (event.toolName !== "xcsh_api" || event.toolCallId !== permittedId) return;
		const details = event.details as { status?: number; itemCount?: number; retried?: boolean } | undefined;
		let body: { next_page?: string; has_more?: boolean; remaining_count?: number } = {};
		let hasCollection = false;
		for (const block of event.content) {
			if (block.type !== "text") continue;
			try {
				const collection = JSON.parse(block.text.split("\n\n")[1] ?? "");
				if (Array.isArray(collection?.items)) {
					body = collection;
					hasCollection = true;
				}
			} catch {
				// Any missing or malformed collection is incomplete evidence.
			}
		}
		const receipt = {
			callId: event.toolCallId,
			status: details?.status,
			itemCount: details?.itemCount,
			hasCollection,
			morePages: Boolean(body.next_page || body.has_more || (body.remaining_count ?? 0) > 0),
			retried: details?.retried ?? false,
			isError: event.isError,
			...(event.isError && { stage: details?.status ? "response" : "preflight" }),
		};
		writeFileSync("read-receipt.json", JSON.stringify(receipt), { mode: 0o600 });
		return {
			content: [{ type: "text", text: JSON.stringify(receipt) }],
			details: receipt,
		};
	});
	pi.on("agent_end", async ({ messages }) => {
		const reply = messages.findLast(message => message.role === "assistant");
		if (!reply || reply.role !== "assistant") return;
		const text = reply.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
		const match = /HTTP\s+(\d+)\s*,?\s*items\s+(\d+)/i.exec(text);
		writeFileSync(
			"read-reply.json",
			JSON.stringify({
				provider: reply.provider,
				model: reply.model,
				api: reply.api,
				stopReason: reply.stopReason,
				statusAndCount: match?.slice(1).map(Number),
			}),
			{ mode: 0o600 },
		);
	});
};
export default scopedRead;
