/** Data-only presentation contract. Plugins do not import a renderer at runtime. */
export type PluginSection = {
	title?: string;
	/** Join the enclosing tool frame at this title. Other surfaces use a local heading. */
	titleStyle?: "divider";
} & (
	| {
			kind: "fields";
			values: Readonly<Record<string, unknown>>;
			previewFields?: number | "all";
			/** Plain fields start at the section margin. The default adds a tree leader. */
			layout?: "plain";
	  }
	| { kind: "list"; items: readonly string[] }
	| {
			kind: "table";
			columns: readonly {
				key: string;
				label?: string;
				align?: "left" | "right";
				minWidth?: number;
				maxWidth?: number;
			}[];
			rows: readonly Readonly<Record<string, unknown>>[];
			/** Complete rows in the collapsed preview; defaults to three. */
			previewRows?: number;
			/** Use the containing frame, or draw one table with full-width rows. */
			layout?: "frameless" | "spans";
			spanRows?: readonly { label: string; text?: string; items?: readonly string[] }[];
	  }
	| { kind: "markdown"; text: string }
	| { kind: "code"; text: string; language?: string; argv?: readonly string[] }
);

export interface PluginView {
	/** Whether an adapter has more evidence to show when expanded. */
	hasHiddenDetails?: boolean;
	/** Show the keyboard hint for expanding evidence by default. */
	showExpandHint?: boolean;
	/** Append automatic expanded evidence by default; provided adapters include complete safe evidence. */
	expandedEvidence?: "append" | "provided";
	/** Automatic streaming/pagination warnings by default; provided adapters explain completion. */
	completeness?: "automatic" | "provided";
	summary?: string;
	warnings?: readonly string[];
	sections?: readonly PluginSection[];
}
export interface PluginPresentationOptions {
	readonly expanded: boolean;
	readonly isPartial: boolean;
	/** Available inner columns, resolved on every render. */
	readonly width?: number;
	readonly spinnerFrame?: number;
}
export interface PluginPresentation<TArgs = unknown, TResult = unknown> {
	call?: (args: TArgs, options: PluginPresentationOptions) => PluginView | undefined;
	result?: (result: TResult, options: PluginPresentationOptions, args: TArgs) => PluginView | undefined;
}
