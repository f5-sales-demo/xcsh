import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	getCellDimensions,
	ImageProtocol,
	setCellDimensions,
	setTerminalImageProtocol,
	TERMINAL,
	TUI,
} from "@f5-sales-demo/pi-tui";
import { VirtualTerminal } from "./virtual-terminal";

const environment = {
	SSH_TTY: "/dev/pts/test",
	TERM: "xterm-256color",
	HERDR_ENV: undefined,
	HERDR_KITTY_GRAPHICS: undefined,
	HERDR_PANE_ID: undefined,
	HERDR_TAB_ID: undefined,
	HERDR_WORKSPACE_ID: undefined,
	PI_FORCE_IMAGE_PROTOCOL: undefined,
};
const saved = Object.fromEntries(Object.keys(environment).map(key => [key, Bun.env[key]]));
const stdinIsTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const stdoutIsTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
const originalProtocol = TERMINAL.imageProtocol;
const originalCells = getCellDimensions();

class ProbeTerminal extends VirtualTerminal {
	output = "";

	override write(data: string): void {
		this.output += data;
		super.write(data);
	}

	get queryId(): string | undefined {
		return /\x1b_Gi=(\d+),a=q,t=d,f=24,s=1,v=1;AAAA\x1b\\/u.exec(this.output)?.[1];
	}
}

function setEnvironment(values: Record<string, string | undefined>): void {
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
}

beforeEach(() => {
	setEnvironment(environment);
	setTerminalImageProtocol(null);
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
});

afterEach(() => {
	setEnvironment(saved);
	setTerminalImageProtocol(originalProtocol);
	setCellDimensions(originalCells);
	if (stdinIsTty) Object.defineProperty(process.stdin, "isTTY", stdinIsTty);
	else Reflect.deleteProperty(process.stdin, "isTTY");
	if (stdoutIsTty) Object.defineProperty(process.stdout, "isTTY", stdoutIsTty);
	else Reflect.deleteProperty(process.stdout, "isTTY");
});

test("learns Kitty graphics and measured cell dimensions over SSH without environment hints", () => {
	const terminal = new ProbeTerminal();
	const tui = new TUI(terminal);
	const keys: string[] = [];
	tui.setFocus({ render: () => [], invalidate() {}, handleInput: data => keys.push(data) });
	try {
		tui.start();
		const id = terminal.queryId;
		expect(id).toBeDefined();
		expect(TERMINAL.imageProtocol).toBeNull();
		expect(terminal.output).not.toContain("\x1b[16t");
		terminal.sendInput("\x1b_Gi=0;OK\x1b\\");
		expect(TERMINAL.imageProtocol).toBeNull();
		terminal.sendInput(`\x1b_Gi=${id};OK\x1b\\`);
		expect(TERMINAL.imageProtocol).toBe(ImageProtocol.Kitty);
		expect(terminal.output).toContain("\x1b[16t");
		terminal.sendInput("a");
		terminal.sendInput("\x1b");
		terminal.sendInput("\x1b[6;33;16t");
		expect(getCellDimensions()).toEqual({ widthPx: 16, heightPx: 33 });
		expect(keys).toEqual(["a", "\x1b"]);
	} finally {
		tui.stop();
	}
});

test("a rejected graphics query leaves rendering in text mode and keeps replies out of the editor", () => {
	const terminal = new ProbeTerminal();
	const tui = new TUI(terminal);
	const keys: string[] = [];
	tui.setFocus({ render: () => [], invalidate() {}, handleInput: data => keys.push(data) });
	try {
		tui.start();
		const id = terminal.queryId;
		expect(id).toBeDefined();
		terminal.sendInput(`\x1b_Gi=${id};ENOTSUP: unsupported\x1b\\`);
		terminal.sendInput("a");
		expect(TERMINAL.imageProtocol).toBeNull();
		expect(terminal.output).not.toContain("\x1b[16t");
		expect(keys).toEqual(["a"]);
	} finally {
		tui.stop();
	}
});

test.each([
	["explicit protocol opt-out", { PI_FORCE_IMAGE_PROTOCOL: "off" }],
	["Herdr graphics opt-out", { HERDR_ENV: "1" }],
	["headless connection", { SSH_TTY: undefined }],
	["dumb terminal", { TERM: "dumb" }],
] as const)("skips Kitty graphics probing with %s", (_, overrides) => {
	setEnvironment(overrides);
	const terminal = new ProbeTerminal();
	const tui = new TUI(terminal);
	try {
		tui.start();
		expect(terminal.queryId).toBeUndefined();
		expect(TERMINAL.imageProtocol).toBeNull();
	} finally {
		tui.stop();
	}
});
