import type { InteractiveModeContext } from "../modes/types";
import { assertAIAssistantOperationScope } from "../services/ai-assistant-operations";
import { captureContextExecution, runWithContextExecution } from "../services/context-execution";
import type { SignatureRequest } from "../services/waf-signatures";
import { type SignatureReport, WAF_SIGNATURE_TITLE, WAF_SIGNATURE_TOOL_NAME } from "../tools/waf-signatures";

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
		const url = binding.environment.XCSH_API_URL;
		if (request.coverage && !text.startsWith("/") && url && URL.canParse(url)) {
			assertAIAssistantOperationScope(text, {
				namespace: binding.environment.XCSH_NAMESPACE ?? "",
				tenant: binding.delegatedTenant?.routeName ?? new URL(url).hostname.split(".")[0]!,
			});
		}
		const tool = session.getToolByName(WAF_SIGNATURE_TOOL_NAME);
		if (!tool || !session.getActiveToolNames().includes(WAF_SIGNATURE_TOOL_NAME))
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
			{ customType: WAF_SIGNATURE_TITLE, content, display: true, details: report },
			{ deliverAs: "nextTurn" },
		);
		ctx.rebuildChatFromMessages();
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
	} catch (err) {
		if (ctx.session === session && session.sessionId === sessionId)
			ctx.showError(err instanceof Error ? err.message : "Signature lookup failed");
	}
}
