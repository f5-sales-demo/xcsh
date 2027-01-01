type NativeClassification = readonly [intent: string, ...anchors: string[]];

// A null entry keeps the factory on its internal or explicit workflow.
export const baseClassifications: Readonly<Record<string, NativeClassification | null>> = {
	classify: [
		"classify text against user-specified categories",
		"classify text",
		"sort these sentences",
		"label these records",
	],
	person_profile: [
		"inspect or update the personal profile",
		"my person profile",
		"saved personal details",
		"personal profile",
	],
	tls_audit: ["audit an explicit public TLS endpoint", "TLS audit", "TLS handshake", "TLS certificate"],
	waf_signatures: ["look up public WAF signature guidance", "WAF signatures", "WAF rule signature", "signature ID"],
	xcsh_login: [
		"inspect or select a saved F5 XC login profile",
		"XC login profile",
		"selected XC connection",
		"active tenant",
	],
	machine_profile: ["inspect local machine capabilities", "machine profile", "hardware resources", "machine hardware"],
	ast_grep: ["search source structurally", "AST search", "syntax tree search", "structural search"],
	ast_edit: ["edit code using its syntax tree", "AST edit", "syntax tree edit", "structural edit"],
	render_mermaid: ["render a Mermaid diagram", "Mermaid diagram", "Mermaid source"],
	request_user_input: null,
	request_user_input_async: null,
	bash: [
		"run local shell commands or inspect local Git history",
		"local Git",
		"Git history",
		"commit history",
		"shell command",
		"git log",
	],
	write_stdin: ["send input to a running local process", "running process", "process stdin", "input stream"],
	clock_sleep: ["wait for a duration", "wait for", "pause for", "wait until"],
	clock_curr_time: ["read the current time", "current time", "clock say", "time is it"],
	debug: null,
	python: ["run a Python calculation or script", "Python script", "Python snippet", "run Python"],
	calc: ["calculate a numeric result", "calculate", "compute", "arithmetic"],
	ssh: ["access a configured remote shell", "SSH", "remote shell", "remote terminal"],
	edit: ["edit selected lines in a workspace file", "edit the file", "replace the line", "revise the line"],
	find: ["find workspace paths by name or pattern", "find files", "find the file", "file paths", "matching paths"],
	grep: ["search workspace text for a pattern", "search for", "grep", "find occurrences", "search the checkout"],
	lsp: [
		"use language server navigation or diagnostics",
		"language server",
		"go to definition",
		"find references",
		"symbol references",
	],
	notebook: ["work with a Jupyter notebook", "Jupyter notebook", "notebook cell", "cell in the notebook"],
	read: [
		"read workspace files or directories",
		"read the file",
		"read the local file",
		"show file contents",
		"open the file",
		"contents of the file",
	],
	display_media: ["display local media", "display the image", "show the image", "display this picture"],
	render_map: null,
	xcsh_map: [
		"render geographic points on a map",
		"map these locations",
		"render a map",
		"plot these coordinates",
		"map regional edges",
		"regional edge map",
	],
	inspect_image: [
		"inspect the contents of an image",
		"inspect the image",
		"describe the screenshot",
		"what the screenshot depicts",
	],
	browser: [
		"interact with a web page in a browser",
		"in the browser",
		"open the website",
		"browser tab",
		"browser window",
	],
	catalog_workflow_runner: null,
	checkpoint: ["save a workspace checkpoint", "save a checkpoint", "create a checkpoint", "snapshot of the workspace"],
	rewind: [
		"restore a workspace checkpoint",
		"restore a checkpoint",
		"rewind the workspace",
		"previous workspace snapshot",
	],
	task: ["delegate a task to a subagent", "subagent", "delegate this task", "hand off this task"],
	cancel_job: ["cancel a running background job", "cancel the job", "stop the job", "halt the background job"],
	poll: ["check a pending asynchronous job", "check the job", "poll the job", "background job status"],
	todo_write: ["maintain the task list", "update the task list", "add a todo", "todo list"],
	web_search: ["search the public web", "search the web", "search online", "look up online", "search the internet"],
	search_tool_bm25: ["discover registered tools", "find a tool", "search tools", "tool discovery", "available tools"],
	write: ["write or create a workspace file", "write a file", "create a file", "save to a file", "save this text to"],
	xcsh_console: [
		"search the local F5 Distributed Cloud Console catalog",
		"XC Console",
		"Console applications",
		"Console catalog",
	],
	xcsh_docs: [
		"retrieve documentation evidence and citations for project and sales demo pages, general F5 products, or pinned Terraform provider schema",
		"documentation",
		"docs",
		"Canada topology",
		"sales demo",
		"Regional Edge",
		"provider schema",
		"Terraform field",
		"published guide",
	],
	xcsh_cloudstatus: [
		"read public F5 cloud status and uptime, Regional Edge locations, and Internet routing evidence",
		"public cloud outages",
		"cloud status",
		"regional edge",
		"public service incidents",
		"F5 scheduled maintenance",
		"RDAP",
		"RPKI",
		"BGP",
	],
	xc_configuration_guidance: [
		"look up F5 XC configuration field guidance",
		"XC configuration guidance",
		"XC configuration field",
		"XC field documentation",
	],
	xcsh_blindfold: [
		"seal a secret offline with a supplied public key and policy",
		"blindfold",
		"seal a secret",
		"seal this value",
	],
	set_presentation_profile: ["select a presentation profile", "presentation profile", "presentation style"],
	get_page_context: ["read available host page context", "page context", "active page", "host page details"],
	xcsh_backup: null,
	xcsh_ai_assistant: null,
	submit_result: null,
	report_finding: null,
	report_tool_issue: null,
	resolve: null,
};

// Mixed tools keep their public operations in the base catalog. Scoped calls
// use the same tool identity and are checked by their operation arguments.
export const tenantClassifications: Readonly<Record<string, NativeClassification>> = {
	xcsh_blindfold: [
		"seal with saved XC key material or offline inputs",
		"blindfold",
		"seal a secret",
		"seal this value",
	],
	waf_signatures: [
		"look up public signatures or check a specific XC policy",
		"WAF signatures",
		"WAF rule signature",
		"signature ID",
	],
	xcsh_api: [
		"read F5 XC resource configuration under the selected context",
		"F5 XC API",
		"origin pool",
		"XC origin pool",
		"XC configuration",
		"application inventory",
	],
	xcsh_iam: [
		"read F5 XC identity and access inventory",
		"IAM",
		"role bindings",
		"user groups",
		"XC users",
		"role assignments",
	],
	xcsh_support: [
		"list, search, or check for F5 Distributed Cloud support tickets, or read a specific support case",
		"support cases",
		"case number",
		"support case",
		"support tickets",
		"open tickets",
		"closed tickets",
		"my tickets",
		"tickets",
	],
	domain_challenge_pending: [
		"read pending domain validation challenges",
		"domain challenge",
		"pending validation",
		"DNS validation challenges",
	],
	"xcsh_tenant-overview": [
		"read the active F5 XC tenant overview and tenant settings fields",
		"tenant overview",
		"tenant settings",
		"tenant IP address",
		"default IPv4 VIP",
		"Login Options",
		"API token expiry",
		"idle session timeout",
	],
	xcsh_quotas: [
		"read XC tenant quota limits and usage",
		"tenant quotas",
		"quota usage",
		"quota headroom",
		"resource limits",
	],
	tls_audit: [
		"audit public endpoints or configuration",
		"TLS configuration",
		"TLS audit",
		"configured listener",
		"TLS handshake",
		"TLS certificate",
	],
	xcsh_console: [
		"search the Console catalog, open a scoped Console link, or read inventory",
		"Console link",
		"Console inventory",
		"XC Console",
		"Console applications",
	],
	xc_configuration_guidance: [
		"read configuration for an exact XC guidance target",
		"XC configuration guidance",
		"XC configuration",
		"XC configuration field",
		"XC field documentation",
	],
};

export const nativeClassifications = { ...baseClassifications, ...tenantClassifications };

export function nativeClassificationsForContext(tenantReady: boolean): typeof nativeClassifications {
	return tenantReady ? nativeClassifications : baseClassifications;
}

export function nativeCallNeedsContext(name: string, args: Record<string, unknown>): boolean {
	switch (name) {
		case "tls_audit":
			return !!(args.loadBalancer || args.inventory || args.listenerContinuation || args.clientTelemetry);
		case "xcsh_console":
			return args.action === "link" || args.action === "inventory";
		case "xc_configuration_guidance":
			return !!args.target;
		case "xcsh_blindfold":
			return !(
				(args.operation === "encrypt" || args.operation === "certificate") &&
				args.publicKey &&
				args.policyDocument
			);
		case "waf_signatures":
			return !(
				args.operation === "research" ||
				(args.operation === "policy" && args.defaultPolicy && !args.application && !args.previous) ||
				(!args.operation && args.publicOnly && !args.previous)
			);
		case "xcsh_backup":
			return args.mode !== "verify";
		case "xcsh_ai_assistant":
			return true;
		default:
			return Object.hasOwn(tenantClassifications, name);
	}
}
