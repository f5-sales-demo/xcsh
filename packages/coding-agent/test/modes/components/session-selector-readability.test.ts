import { beforeAll, describe, expect, it, vi } from "bun:test";
import { SessionSelectorComponent } from "../../../src/modes/components/session-selector";
import { initTheme } from "../../../src/modes/theme/theme";
import type { SessionInfo } from "../../../src/session/session-manager";

beforeAll(() => initTheme());

const longTitle = "ANSI café 東京 session title with a deliberately complete selected value";
const longMessage =
	"FIRST-MESSAGE-START This ANSI café 東京 session summary must remain complete across every constrained terminal detail page without dropping any explanatory words. FIRST-MESSAGE-END";

function session(): SessionInfo {
	return {
		path: "/synthetic/workspace/café-東京/session-with-a-deliberately-long-path.jsonl",
		id: "synthetic-session-café-東京-with-a-long-identifier",
		cwd: "/synthetic/workspace/café-東京/with-a-long-directory-name",
		title: `\u001b[33m${longTitle}\u001b[39m`,
		created: new Date("2026-01-01T00:00:00Z"),
		modified: new Date("2026-01-02T00:00:00Z"),
		messageCount: 7,
		firstMessage: longMessage,
		allMessagesText: longMessage,
	};
}

describe("in-session resume picker", () => {
	it("opens fullscreen and dispatches a selected session to review with one Enter", () => {
		const resume = vi.fn();
		const picker = new SessionSelectorComponent([session()], resume, vi.fn(), vi.fn(), undefined, {
			getTerminalRows: () => 18,
		});
		const frame = picker.render(48).map(line => Bun.stripANSI(line));
		expect(frame).toHaveLength(18);
		expect(frame[0]).toContain("Resume a previous session");
		expect(frame.at(-4)).toContain("1 / 1");
		picker.handleInput("\r");
		expect(resume).toHaveBeenCalledTimes(1);
		expect(resume).toHaveBeenCalledWith(session().path);
	});

	it("opens a read-only transcript, finds text, browses prompts and closes with q", async () => {
		const resume = vi.fn();
		const cancel = vi.fn();
		const picker = new SessionSelectorComponent([session()], resume, cancel, vi.fn(), undefined, {
			loadTranscript: async () => [
				{ role: "user", text: "First prompt" },
				{ role: "assistant", text: "Rare answer" },
				{ role: "user", text: "Second prompt" },
			],
		});
		const screen = () => Bun.stripANSI(picker.render(60).join("\n"));
		picker.handleInput("\x14");
		await Promise.resolve();
		expect(screen()).toContain("Rare answer");
		picker.handleInput("\x1bOR");
		for (const char of "rare") picker.handleInput(char);
		expect(screen()).toContain("Find: rare");
		picker.handleInput("\r");
		picker.handleInput("\x1b");
		picker.handleInput("\x1b");
		expect(screen()).toContain("Browse prompts");
		picker.handleInput("\x1b[B");
		picker.handleInput("\r");
		expect(screen()).toContain("Second prompt");
		expect(resume).not.toHaveBeenCalled();
		picker.handleInput("\x00");
		expect(screen()).toContain("Select transcript");
		picker.handleInput("\x1b[B");
		picker.handleInput("q");
		expect(screen()).toContain("Resume a previous session");
		picker.handleInput("\x14");
		await Promise.resolve();
		picker.handleInput("/");
		expect(screen()).toContain("Find:");
		picker.handleInput("\x03");
		picker.handleInput("\x14");
		expect(screen()).toContain("Resume a previous session");
		expect(cancel).not.toHaveBeenCalled();
	});
});

describe("startup session picker", () => {
	it("clears search without losing the highlighted session and resumes with one Enter", () => {
		const misleading = { ...session(), title: "S e c o n d" };
		const other = { ...session(), id: "second-id", path: "/other.jsonl", title: "Second project" };
		const onResume = vi.fn();
		const onCancel = vi.fn();
		const component = new SessionSelectorComponent([misleading, other], onResume, onCancel, vi.fn(), undefined, {
			startup: true,
		});
		for (const char of "sECOND") component.handleInput(char);
		const filtered = Bun.stripANSI(component.render(52).join("\n"));
		expect(filtered).toContain("esc clear");
		expect(filtered).toContain("1 / 1 · 100%");
		expect(filtered).toContain("Second project");
		component.handleInput("\x1b");
		expect(onCancel).not.toHaveBeenCalled();
		component.handleInput("\r");
		expect(onResume).toHaveBeenCalledWith(other.path);
	});

	it("distinguishes an empty scope from an empty result, starts fresh and quits", () => {
		const fresh = vi.fn();
		const quit = vi.fn();
		const component = new SessionSelectorComponent([], vi.fn(), fresh, quit, undefined, { startup: true });
		expect(Bun.stripANSI(component.render(40).join("\n"))).toContain("No sessions in this scope");
		component.handleInput("x");
		expect(Bun.stripANSI(component.render(40).join("\n"))).toContain("No matching sessions");
		component.handleInput("\x1b");
		expect(fresh).not.toHaveBeenCalled();
		component.handleInput("\x1b");
		expect(fresh).toHaveBeenCalledTimes(1);
		component.handleInput("\x03");
		expect(quit).toHaveBeenCalledTimes(1);
	});
});

describe("fullscreen resume picker navigation", () => {
	const local = { ...session(), id: "local", title: "Local history" };
	const sibling = { ...session(), id: "sibling", title: "Sibling history", path: "/sibling.jsonl", cwd: "/sibling" };

	it("pins the indicator and controls below the viewport after a resize", () => {
		let rows = 26;
		const picker = new SessionSelectorComponent([local], vi.fn(), vi.fn(), vi.fn(), undefined, {
			startup: true,
			getTerminalRows: () => rows,
		});
		for (const [width, height] of [
			[73, 26],
			[48, 18],
		]) {
			rows = height;
			const lines = picker.render(width).map(line => Bun.stripANSI(line));
			expect(lines).toHaveLength(height);
			expect(lines[0]).toContain("Resume a previous session");
			expect(lines.at(-4)).toContain("1 / 1 · 100%");
			expect(lines.at(-3)).toContain("enter resume");
			expect(lines.at(-2)).toContain("⌃t preview");
			expect(lines.at(-1)).toBe("");
		}
	});

	it("uses Tab to move toolbar focus and horizontal arrows to change the focused value", () => {
		const picker = new SessionSelectorComponent([local], vi.fn(), vi.fn(), vi.fn(), undefined, {
			startup: true,
			allSessions: [local, sibling],
		});
		const screen = () => Bun.stripANSI(picker.render(73).join("\n"));
		picker.handleInput("\t");
		expect(screen()).not.toContain("Sibling history");
		picker.handleInput("\x1b[Z");
		picker.handleInput("\x1b[C");
		expect(screen()).toContain("Sibling history");
		expect(screen()).toContain("Filter: All");
	});

	it("pages by the visible list height and keeps the selection visible on resize", () => {
		let rows = 24;
		const sessions = Array.from({ length: 40 }, (_, index) => ({
			...local,
			id: String(index),
			path: `/session-${index}.jsonl`,
			title: `Conversation ${index + 1}`,
		}));
		const picker = new SessionSelectorComponent(sessions, vi.fn(), vi.fn(), vi.fn(), undefined, {
			startup: true,
			getTerminalRows: () => rows,
		});
		picker.render(80);
		picker.handleInput("\x1b[6~");
		expect(Bun.stripANSI(picker.render(80).at(-4)!)).toContain("15 / 40");
		rows = 16;
		const lines = picker.render(52).map(line => Bun.stripANSI(line));
		expect(lines.at(-4)).toContain("15 / 40");
		expect(lines.some(line => line.includes("Conversation 15"))).toBe(true);
	});
	it("archives with Ctrl+A and restores from the archived status without opening a conversation", async () => {
		const archive = vi.fn(async () => {});
		const resume = vi.fn();
		const picker = new SessionSelectorComponent([local], resume, vi.fn(), vi.fn(), undefined, {
			startup: true,
			onArchive: archive,
		});
		picker.handleInput("\x01");
		await Promise.resolve();
		expect(archive).toHaveBeenCalledWith(local, true);
		picker.handleInput("\t");
		picker.handleInput("\x1b[C");
		expect(Bun.stripANSI(picker.render(73).join("\n"))).toContain("Archived");
		picker.handleInput("\r");
		await Promise.resolve();
		expect(archive).toHaveBeenLastCalledWith(expect.objectContaining({ id: local.id, archived: true }), false);
		expect(resume).not.toHaveBeenCalled();
	});
});

it("reserves the top and bottom overflow rows and reports the same scroll position as Codex", () => {
	const sessions = Array.from({ length: 22 }, (_, index) => ({
		...session(),
		id: String(index),
		path: `/session-${index}.jsonl`,
		title: `Conversation ${index + 1}`,
	}));
	const picker = new SessionSelectorComponent(sessions, vi.fn(), vi.fn(), vi.fn(), undefined, {
		startup: true,
		getTerminalRows: () => 24,
		onArchive: async () => {},
	});
	const screen = () => picker.render(71).map(line => Bun.stripANSI(line));
	expect(screen().at(-5)?.trim()).toBe("↓ more");
	expect(screen().at(-3)).toContain("archive");
	picker.handleInput("\x1b[6~");
	const lines = screen();
	expect(lines[6].trim()).toBe("↑ more");
	expect(lines.at(-5)?.trim()).toBe("↓ more");
	expect(lines.at(-4)).toContain("15 / 22 · 30%");
});
