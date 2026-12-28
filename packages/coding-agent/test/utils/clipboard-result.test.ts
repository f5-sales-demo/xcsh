import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as native from "@f5-sales-demo/pi-natives";
import { copyToClipboardWithDelivery, copyToClipboardWithResult } from "../../src/utils/clipboard";
import { restoreEnv } from "../helpers/env";

afterEach(() => vi.restoreAllMocks());

describe("copyToClipboardWithResult", () => {
	it("reports native clipboard success", async () => {
		vi.spyOn(native, "copyToClipboard").mockImplementation(() => undefined);
		expect(await copyToClipboardWithResult("copy me")).toEqual({ ok: true });
	});

	it("reports an actionable failure when no clipboard transport succeeds", async () => {
		vi.spyOn(native, "copyToClipboard").mockImplementation(() => {
			throw new Error("clipboard unavailable");
		});
		expect(await copyToClipboardWithResult("copy me")).toEqual({
			ok: false,
			error: "clipboard unavailable",
		});
	});
});

describe("clipboard delivery evidence", () => {
	it("retains UTF-8 plain text with optional native HTML", async () => {
		const nativeCopy = vi.spyOn(native, "copyToClipboard").mockImplementation(() => undefined);
		const plain = "東京\tα";
		const html = "<table><tr><td>東京</td><td>α</td></tr></table>";
		expect(await copyToClipboardWithDelivery(plain, html)).toEqual({ ok: true, delivery: "copied" });
		expect(nativeCopy).toHaveBeenCalledWith(plain, html);
	});

	it("waits for native completion before confirming a copy", async () => {
		const pending = Promise.withResolvers<void>();
		vi.spyOn(native, "copyToClipboard").mockImplementation(() => pending.promise);
		let settled = false;
		const result = copyToClipboardWithDelivery("synthetic clipboard text").then(value => {
			settled = true;
			return value;
		});
		await Bun.sleep(0);
		expect(settled).toBe(false);
		pending.resolve();
		expect(await result).toEqual({ ok: true, delivery: "copied" });
	});

	it.each([false, true])("terminal writes are requests, and failed writes do not count (failed: %s)", async failed => {
		const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
		const pending = Promise.withResolvers<void>();
		const writes: string[] = [];
		vi.spyOn(native, "copyToClipboard").mockImplementation(() => {
			throw new Error("native clipboard unavailable");
		});
		const writer = vi.spyOn(process.stdout, "write").mockImplementation(((
			text: string,
			callback: (error?: Error) => void,
		) => {
			writes.push(text);
			void pending.promise.then(() => callback(failed ? new Error("terminal write failed") : undefined));
			return true;
		}) as typeof process.stdout.write);
		try {
			let settled = false;
			const result = copyToClipboardWithDelivery("synthetic").then(value => {
				settled = true;
				return value;
			});
			await Bun.sleep(0);
			expect(settled).toBe(false);
			pending.resolve();
			expect(await result).toEqual(
				failed ? { ok: false, error: "native clipboard unavailable" } : { ok: true, delivery: "requested" },
			);
			expect(writes).toEqual(["\x1b]52;c;c3ludGhldGlj\x07"]);
		} finally {
			pending.resolve();
			writer.mockRestore();
			if (descriptor) Object.defineProperty(process.stdout, "isTTY", descriptor);
			else Reflect.deleteProperty(process.stdout, "isTTY");
		}
	});

	it("a failed terminal write cannot turn a successful native fallback into an error", async () => {
		const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
		const writer = vi.spyOn(process.stdout, "write").mockImplementation(((
			_text: string,
			callback: (error?: Error) => void,
		) => {
			callback(new Error("Synthetic broken pipe"));
			return false;
		}) as typeof process.stdout.write);
		vi.spyOn(native, "copyToClipboard").mockImplementation(() => {
			// Streams can emit their error after invoking the write callback.
			process.stdout.emit("error", new Error("Synthetic broken pipe"));
		});
		try {
			expect(await copyToClipboardWithDelivery("synthetic")).toEqual({ ok: true, delivery: "copied" });
		} finally {
			writer.mockRestore();
			if (descriptor) Object.defineProperty(process.stdout, "isTTY", descriptor);
			else Reflect.deleteProperty(process.stdout, "isTTY");
		}
	});
});

describe("local macOS Ghostty clipboard", () => {
	const platform = process.platform;
	const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	const fallback = "\x1b]52;c;c3ludGhldGlj\x07";
	let env: NodeJS.ProcessEnv;
	let events: string[];

	beforeEach(() => {
		env = { ...process.env };
		restoreEnv({ TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.4.0" });
		Object.defineProperty(process, "platform", { value: "darwin", configurable: true, writable: true });
		Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
		events = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((text: string, callback: () => void) => {
			events.push(text);
			callback();
			return true;
		}) as typeof process.stdout.write);
	});

	afterEach(() => {
		restoreEnv(env);
		Object.defineProperty(process, "platform", { value: platform, configurable: true, writable: true });
		if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
		else Reflect.deleteProperty(process.stdout, "isTTY");
	});

	it("uses one clipboard writer when native delivery succeeds", async () => {
		const nativeCopy = vi.spyOn(native, "copyToClipboard").mockImplementation(() => {
			events.push("native");
		});
		expect(await copyToClipboardWithDelivery("synthetic", "<em>synthetic</em>")).toEqual({
			ok: true,
			delivery: "copied",
		});
		expect(nativeCopy).toHaveBeenCalledWith("synthetic", "<em>synthetic</em>");
		expect(events).toEqual(["native"]);
	});

	it("requests terminal delivery after native failure", async () => {
		vi.spyOn(native, "copyToClipboard").mockImplementation(() => {
			events.push("native");
			throw new Error("clipboard unavailable");
		});
		expect(await copyToClipboardWithDelivery("synthetic")).toEqual({ ok: true, delivery: "requested" });
		expect(events).toEqual(["native", fallback]);
	});

	it.each(["SSH_CONNECTION", "HERDR_ENV"] as const)("preserves terminal-first delivery under %s", async key => {
		process.env[key] = "1";
		vi.spyOn(native, "copyToClipboard").mockImplementation(() => {
			events.push("native");
		});
		expect(await copyToClipboardWithDelivery("synthetic")).toEqual({ ok: true, delivery: "copied" });
		expect(events).toEqual([fallback, "native"]);
	});
});
