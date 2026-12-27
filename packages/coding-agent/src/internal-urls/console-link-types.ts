export type ConsoleAccess = "direct" | "managed_support";
export type ConsoleCollection = "forms" | "api-fields" | "workflows";
export type ConsoleRoute = [
	id: string,
	template: string,
	workspace: string | null,
	label: string,
	kinds: string[],
	type: "object" | "list" | "page",
	evidence: [direct: string | null, managed: string | null],
	fallback: [direct: string | null, managed: string | null],
	redirect?: [direct: string | null, managed: string | null],
];
export type ApiConsoleMapping = [
	path: string,
	kind: string,
	listOperation: string,
	getOperation: string | null,
	lists: string[],
	objects: string[],
];
export type ConsoleSearchEntry = [
	category: "workspace" | "navigation" | "route" | "resource" | ConsoleCollection,
	id: string,
	label: string,
	workspace: string | null,
	terms: string[],
	target: [direct: string | null, managed: string | null],
	parent: string | null,
	availability?: number,
];

export type ConsoleCatalogFacts =
	| { collection: "forms"; fields: { name: string; section?: string; required?: boolean; widget?: string }[] }
	| { collection: "api-fields"; resource: string; section: string; type: string }
	| { collection: "workflows"; operation: string; confidence: string; resources: string[] };

export interface ConsoleSearchIndex {
	entries: [
		category: ConsoleSearchEntry[0],
		id: string,
		label: string,
		workspace: string | null,
		target: ConsoleSearchEntry[5],
		parent: string | null,
		availability?: number,
	][];
	exact: Record<string, number[]>;
	tokens: Record<string, number[]>;
	facts?: Record<string, ConsoleCatalogFacts>;
}

export function normalizeConsoleTerm(text: string): string {
	return text
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}
