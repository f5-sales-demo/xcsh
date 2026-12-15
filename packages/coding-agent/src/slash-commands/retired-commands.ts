const replacements = new Map([
	["models", "/model"],
	["status", "/extensions"],
	["bg", "/background"],
	["quit", "/exit"],
	["plugin", "/plugins"],
	["marketplace", "/plugins"],
]);

export function isRetiredSlashCommandName(name: string): boolean {
	return replacements.has(name.toLowerCase());
}

const marketplaceActions = new Map([
	["add", "add"],
	["remove", "remove"],
	["rm", "remove"],
	["update", "update"],
]);

const envActions = new Map([
	["set", "set KEY=VALUE"],
	["add", "set KEY=VALUE"],
	["unset", "unset KEY"],
	["remove", "unset KEY"],
	["clear", "unset KEY"],
	["delete", "unset KEY"],
]);

/** Produce usage text without echoing arguments, which can contain credentials. */
export function retiredSlashCommandReplacement(
	name: string,
	args: string,
	subcommands?: readonly { name: string }[],
): string | undefined {
	const [action, nested] = args.toLowerCase().split(/\s+/);
	if (name === "plugins" || name === "plugin" || name === "marketplace") {
		const marketplaceAction = marketplaceActions.get(action);
		if (marketplaceAction) return `/plugins marketplace ${marketplaceAction}`;
		if (action === "marketplace" && nested === "rm") return "/plugins marketplace remove";
		if (action === "installed") return "/plugins list";
		if (name === "plugin" && subcommands?.some(sub => sub.name === action)) return `/plugins ${action}`;
		if (name === "marketplace" && ["enable", "disable", "list"].includes(action)) {
			return `/plugins marketplace ${action}`;
		}
	}
	if (name === "browser") {
		if (action === "hidden") return "/browser headless";
		if (action === "show" || action === "headful") return "/browser visible";
	}
	if (name === "memory") {
		if (action === "reset") return "/memory clear";
		if (action === "rebuild") return "/memory enqueue";
	}
	if (name === "ssh" && action === "rm") return "/ssh remove";
	if (name === "export" && ["--copy", "clipboard", "copy"].includes(args.toLowerCase())) return "/dump";
	if (name === "context") {
		if (action === "env") {
			const envAction = envActions.get(nested);
			if (envAction && nested !== "set" && nested !== "unset") return `/context env ${envAction}`;
			if (nested !== "set" && nested !== "unset" && nested !== "list" && /(?:^|\s)[a-z_][a-z0-9_]*=/i.test(args)) {
				return "/context env set KEY=VALUE";
			}
		} else if (action && !subcommands?.some(sub => sub.name === action)) {
			const envAction = envActions.get(action);
			if (envAction) return `/context env ${envAction}`;
			if (args === "-") return "/context activate -";
			if (/^[a-z_][a-z0-9_]*=/.test(action)) return "/context env set KEY=VALUE";
			if (/^[a-z0-9_-]{1,64}$/.test(action)) return "/context activate NAME [--source local|global]";
		}
	}
	return replacements.get(name);
}
