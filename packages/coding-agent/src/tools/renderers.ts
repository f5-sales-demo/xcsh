/**
 * TUI renderers for built-in tools.
 *
 * These provide rich visualization for tool calls and results in the TUI.
 */
import type { Component } from "@f5-sales-demo/pi-tui";
import { editToolRenderer } from "../edit/renderer";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { lspToolRenderer } from "../lsp/render";
import type { Theme } from "../modes/theme/theme";
import { TENANT_OVERVIEW_TOOL } from "../routing/tenant-overview-intent";
import { taskToolRenderer } from "../task/render";
import { webSearchToolRenderer } from "../web/search/render";
import { actionRenderer } from "./action-renderer";
import { astEditToolRenderer } from "./ast-edit";
import { astGrepToolRenderer } from "./ast-grep";
import { bashToolRenderer } from "./bash";
import { browserRenderer } from "./browser-renderer";
import { calculatorToolRenderer } from "./calculator";
import { debugToolRenderer } from "./debug";
import { displayMediaToolRenderer } from "./display-media-renderer";
import { domainChallengeRenderer } from "./domain-challenge-pending";
import { findToolRenderer } from "./find";
import { grepToolRenderer } from "./grep";
import { inspectImageToolRenderer } from "./inspect-image-renderer";
import { mermaidRenderer } from "./mermaid-renderer";
import { notebookToolRenderer } from "./notebook";
import { pythonToolRenderer } from "./python";
import { readToolRenderer } from "./read";
import { resolveToolRenderer } from "./resolve";
import { searchToolBm25Renderer } from "./search-tool-bm25";
import { sshToolRenderer } from "./ssh";
import { todoWriteToolRenderer } from "./todo-write";
import { writeToolRenderer } from "./write";
import { xcshAIAssistantRenderer } from "./xcsh-ai-assistant-renderer";
import { xcshApiToolRenderer } from "./xcsh-api-renderer";
import { xcshBlindfoldRenderer } from "./xcsh-blindfold-renderer";
import { xcshContextToolRenderer } from "./xcsh-context-renderer";
import { xcshIamRenderer } from "./xcsh-iam-renderer";
import { PROJECT_DOCS_TOOL } from "./xcsh-project-docs";
import { projectDocsRenderer } from "./xcsh-project-docs-renderer";
import { xcshTenantOverviewRenderer } from "./xcsh-tenant-overview";
import { xcshTenantQuotasRenderer } from "./xcsh-tenant-quotas";

type ToolRenderer = {
	renderCall: (args: unknown, options: RenderResultOptions, theme: Theme) => Component;
	renderResult: (
		result: { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean },
		options: RenderResultOptions & { renderContext?: Record<string, unknown> },
		theme: Theme,
		args?: unknown,
	) => Component;
	mergeCallAndResult?: boolean;
	/** Render without background box, inline in the response flow */
	inline?: boolean;
};

export const toolRenderers: Record<string, ToolRenderer> = {
	[PROJECT_DOCS_TOOL]: projectDocsRenderer,
	ast_grep: astGrepToolRenderer as ToolRenderer,
	ast_edit: astEditToolRenderer as ToolRenderer,
	bash: bashToolRenderer as ToolRenderer,
	debug: debugToolRenderer as ToolRenderer,
	python: pythonToolRenderer as ToolRenderer,
	calc: calculatorToolRenderer as ToolRenderer,
	edit: editToolRenderer as ToolRenderer,
	find: findToolRenderer as ToolRenderer,
	grep: grepToolRenderer as ToolRenderer,
	lsp: lspToolRenderer as ToolRenderer,
	notebook: notebookToolRenderer as ToolRenderer,
	display_media: displayMediaToolRenderer as ToolRenderer,
	render_map: displayMediaToolRenderer as ToolRenderer,
	xcsh_map: displayMediaToolRenderer as ToolRenderer,
	inspect_image: inspectImageToolRenderer as ToolRenderer,
	read: readToolRenderer as ToolRenderer,
	resolve: resolveToolRenderer as ToolRenderer,
	search_tool_bm25: searchToolBm25Renderer as ToolRenderer,
	ssh: sshToolRenderer as ToolRenderer,
	task: taskToolRenderer as ToolRenderer,
	todo_write: todoWriteToolRenderer as ToolRenderer,
	checkpoint: actionRenderer as ToolRenderer,
	rewind: actionRenderer as ToolRenderer,
	cancel_job: actionRenderer as ToolRenderer,
	poll: actionRenderer as ToolRenderer,
	puppeteer: browserRenderer as ToolRenderer,
	render_mermaid: mermaidRenderer as ToolRenderer,
	web_search: webSearchToolRenderer as ToolRenderer,
	write: writeToolRenderer as ToolRenderer,
	xcsh_api: xcshApiToolRenderer as ToolRenderer,
	xcsh_iam: xcshIamRenderer as ToolRenderer,
	domain_challenge_pending: domainChallengeRenderer as ToolRenderer,
	[TENANT_OVERVIEW_TOOL]: xcshTenantOverviewRenderer as ToolRenderer,
	xcsh_quotas: xcshTenantQuotasRenderer as ToolRenderer,
	xcsh_context: xcshContextToolRenderer,
	xcsh_blindfold: xcshBlindfoldRenderer,
	xcsh_ai_assistant: xcshAIAssistantRenderer as ToolRenderer,
};
