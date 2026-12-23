import type { AssistantMessage, ToolResultMessage } from "@f5-sales-demo/pi-ai";
import { TLS_AUDIT_NAME, tlsAuditReport } from "../../tools/tls-audit";

function plainText(content: ToolResultMessage["content"]): string {
	return content
		.flatMap(part => (part.type === "text" ? [part.text] : []))
		.join(" ")
		.trim();
}

/** Omit an identical local reply when its structured tool card already supplies the result. */
export class PreparedToolTranscript {
	#card?: { name: string; text: string };
	#toolCount = 0;

	reset(): void {
		this.#card = undefined;
		this.#toolCount = 0;
	}

	onToolResult(name: string, result: Pick<ToolResultMessage, "content" | "details" | "isError">): void {
		this.#toolCount++;
		if (
			!result.isError &&
			(name === "xcsh_tenant_quotas" || (name === TLS_AUDIT_NAME && tlsAuditReport(result.details)?.inventory))
		)
			this.#card = { name, text: plainText(result.content) };
	}

	isDuplicate(message: AssistantMessage): boolean {
		const card = this.#card;
		return Boolean(
			card?.text &&
				this.#toolCount === 1 &&
				message.stopReason === "stop" &&
				message.preparedAnswerFor === card.name &&
				message.content.every(part => part.type === "text") &&
				plainText(message.content) === card.text,
		);
	}

	onAssistantReply(message: AssistantMessage): boolean {
		if (!this.#card || this.#toolCount !== 1 || message.stopReason !== "stop") return false;
		if (message.content.some(part => part.type === "toolCall")) return false;
		const duplicate = this.isDuplicate(message);
		this.reset();
		return duplicate;
	}
}
