import type { AssistantMessage, ToolResultMessage } from "@f5-sales-demo/pi-ai";
import { TENANT_OVERVIEW_TOOL } from "../../routing/tenant-overview-intent";
import { isCloudstatusReport } from "../../services/cloudstatus/briefing";
import { hasNamedTlsConfigurationSummary, renderPreparedTlsAuditAnswer } from "../../services/tls-audit-summary";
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
		if (result.isError) return;
		const report = name === TLS_AUDIT_NAME ? tlsAuditReport(result.details) : undefined;
		if (
			name === TENANT_OVERVIEW_TOOL ||
			name === "xcsh_quotas" ||
			(name === "xcsh_cloudstatus" && isCloudstatusReport(result.details)) ||
			report?.inventory
		)
			this.#card = { name, text: plainText(result.content) };
		else if (report && hasNamedTlsConfigurationSummary(report)) {
			const text = renderPreparedTlsAuditAnswer(report);
			if (text) this.#card = { name, text };
		}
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
