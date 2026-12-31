// Explicit commands keep their existing handlers. Entries with conversational
// wording name the handler that owns that route.
type CommandClassification =
	| { context: "base" | "tenant" | "operation"; route: string }
	| { context: "base" | "tenant" | "operation"; route: null };

const explicit = { context: "base", route: null } as const;
const explicitTenant = { context: "tenant", route: null } as const;

export const builtinCommandClassifications: Readonly<Record<string, CommandClassification>> = {
	attach: explicit,
	settings: explicit,
	questions: explicit,
	plan: explicit,
	model: explicit,
	fast: explicit,
	export: explicit,
	dump: explicit,
	share: explicit,
	browser: { context: "base", route: "browser tool for requests to interact with a web page" },
	chrome: explicit,
	copy: explicit,
	open: explicit,
	remote: explicit,
	session: explicit,
	jobs: { context: "base", route: "poll tool for pending jobs" },
	ps: explicit,
	stop: { context: "base", route: "cancel_job tool for a specified job" },
	usage: explicit,
	changelog: explicit,
	hotkeys: explicit,
	tools: { context: "base", route: "search_tool_bm25 for tool discovery" },
	extensions: explicit,
	agents: explicit,
	branch: explicit,
	fork: explicit,
	tree: explicit,
	ssh: { context: "base", route: "ssh tool for a configured remote shell" },
	media: explicit,
	new: explicit,
	compact: explicit,
	recap: explicit,
	handoff: explicit,
	resume: explicit,
	btw: explicit,
	background: explicit,
	debug: explicit,
	memory: explicit,
	rename: explicit,
	move: explicit,
	exit: explicit,
	plugins: { context: "operation", route: "marketplace classifier and registered plugin handlers" },
	"reload-plugins": explicit,
	force: explicit,
	apply: explicitTenant,
	create: explicitTenant,
	delete: explicitTenant,
	describe: explicitTenant,
	diff: explicitTenant,
	signatures: { context: "tenant", route: "waf_signatures for signature catalog lookup and coverage" },
	get: explicitTenant,
	backup: { context: "operation", route: null },
	manifest: explicitTenant,
	context: { context: "base", route: "context status and xcsh_context selection" },
	tenant: { context: "tenant", route: "managed tenant discovery through the context handler" },
	"tenant-overview": { context: "tenant", route: "prepared tenant settings read" },
	namespace: explicitTenant,
	console: { context: "operation", route: "local catalog handler, scoped link or prepared inventory read" },
	docs: { context: "base", route: "xcsh_docs classification and prepared documentation reads" },
	support: { context: "tenant", route: "prepared support case and ticket reads" },
	inventory: { context: "tenant", route: "prepared Console inventory reads and scoped follow-ups" },
	map: { context: "base", route: "xcsh_map and regional edge intent" },
	"cloud-status": { context: "base", route: "xcsh_cloudstatus and public status intent" },
	quotas: { context: "tenant", route: "prepared xcsh_quotas reads" },
	"ai-assistant": { context: "operation", route: "dedicated AI Assistant admission and execution" },
};

/** A mixed command remains discoverable with only its context-free operations. */
export function builtinCommandNeedsContext(name: string, args?: string): boolean {
	if (builtinCommandClassifications[name]?.context === "tenant") return true;
	if (args === undefined) return false;
	const action = args.trim().split(/\s+/, 1)[0];
	switch (name) {
		case "console":
			return action === "link";
		case "backup":
			return action === "full" || action === "partial" || action === "resource";
		case "ai-assistant":
			return action !== "help" && action !== "reset" && action !== "details";
		default:
			return false;
	}
}
