import type { StatusLinePreset, StatusLineSegmentId, StatusLineSeparatorStyle } from "../../../config/settings-schema";
import type { AgentSession } from "../../../session/agent-session";
import type { StatusLineSegmentOptions, StatusLineSettings } from "../status-line";

export type {
	StatusLinePreset,
	StatusLineSegmentId,
	StatusLineSegmentOptions,
	StatusLineSeparatorStyle,
	StatusLineSettings,
};

// ═══════════════════════════════════════════════════════════════════════════
// Segment Rendering
// ═══════════════════════════════════════════════════════════════════════════

export type RGB = readonly [number, number, number];

export interface SegmentContext {
	session: AgentSession;
	width: number;
	cwd: string;
	options: StatusLineSegmentOptions;
	planMode: {
		enabled: boolean;
		paused: boolean;
		reviewDeferred: boolean;
	} | null;
	// Cached values for performance (computed once per render)
	usageStats: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		premiumRequests: number;
		cost: number;
		tokensPerSecond: number | null;
	};
	contextPercent: number;
	contextModel?: string;
	contextWindow: number;
	autoCompactEnabled: boolean;
	subagentCount: number;
	sessionStartTime: number;
	git: {
		branch: string | null;
		status: {
			staged: number;
			unstaged: number;
			untracked: number;
			conflicted: number;
			ahead: number;
			behind: number;
			stashes: number;
			action: string;
		} | null;
		pr: { number: number; url: string } | null;
	};
}

export interface RenderedSegment {
	content: string; // The segment text (may include ANSI color codes)
	expandedContent?: string; // Optional detail when the layout has room for it
	visible: boolean; // Whether to render (e.g., git hidden when not in repo)
	bg?: string; // Optional per-segment background color (ANSI 256/true-color value)
	fg?: string; // Optional per-segment foreground override
}

export interface StatusLineSegment {
	id: StatusLineSegmentId;
	render(ctx: SegmentContext): RenderedSegment;
	truncate?(maxWidth: number, ctx: SegmentContext): RenderedSegment | null;
}

// ═══════════════════════════════════════════════════════════════════════════
// Separator Definition
// ═══════════════════════════════════════════════════════════════════════════

export interface SeparatorDef {
	left: string; // Character for left→right segments
	right: string; // Character for right→left segments (reversed)
	endCaps?: {
		left: string; // Cap for right segments (points left)
		right: string; // Cap for left segments (points right)
		useBgAsFg: boolean;
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// Preset Definition
// ═══════════════════════════════════════════════════════════════════════════

export interface PresetDef {
	leftSegments: StatusLineSegmentId[];
	rightSegments: StatusLineSegmentId[];
	separator: StatusLineSeparatorStyle;
	segmentOptions?: StatusLineSegmentOptions;
	dropOrder?: StatusLineSegmentId[];
}
