import type { InteractiveModeContext } from "../modes/types";
import { captureContextExecution, runWithContextExecution } from "../services/context-execution";
import type { SignatureRequest } from "../services/waf-signatures";
import type { SignatureReport } from "../tools/waf-signatures";

export async function runSignatureCommand(
	ctx: InteractiveModeContext,
	text: string,
	request: SignatureRequest,
	historyCwd?: string,
): Promise<void> {
	const session = ctx.session;
	const sessionId = session.sessionId;
	const binding = captureContextExecution(ctx.settings);
	ctx.editor.addToHistory(text, historyCwd);
	ctx.editor.setText("");
	try {
		const tool = session.getToolByName("waf_signatures");
		if (!tool || !session.getActiveToolNames().includes("waf_signatures"))
			throw Error("WAF signatures tool unavailable in this session.");
		const result = await runWithContextExecution(binding, () =>
			tool.execute(`signatures-${crypto.randomUUID()}`, request),
		);
		if (session.sessionId !== sessionId || ctx.session !== session) return;
		const content = result.content
			.filter(c => c.type === "text")
			.map(c => c.text)
			.join("\n");
		const report = result.details as SignatureReport | undefined;
		if (!report?.summary) throw Error(content || "Signature lookup failed");
		await session.sendCustomMessage(
			{ customType: "WAF signatures", content, display: true, details: report },
			{ deliverAs: "nextTurn" },
		);
		ctx.rebuildChatFromMessages();
	} catch (err) {
		if (ctx.session === session && session.sessionId === sessionId)
			ctx.showError(err instanceof Error ? err.message : "Signature lookup failed");
	}
}
