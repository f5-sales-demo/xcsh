import { execSync } from "node:child_process";
import type { ClipboardImage } from "@f5-sales-demo/pi-natives";
import * as native from "@f5-sales-demo/pi-natives";
import { forwardsTerminalCopyShortcut } from "@f5-sales-demo/pi-tui";

const hasDisplay = process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

/**
 * Copy text to the system clipboard.
 *
 * Uses the native clipboard for direct local macOS Ghostty, with OSC 52 as a fallback.
 * Other terminals request OSC 52 first and also attempt a native copy.
 * On Termux, tries `termux-clipboard-set` before native.
 *
 * @param text - UTF-8 text to place on the clipboard.
 */
export async function copyToClipboard(text: string): Promise<void> {
	await copyToClipboardWithResult(text);
}

export type CopyToClipboardResult = { ok: true } | { ok: false; error: string };

/** Copy text while preserving an actionable failure result for interactive workflows. */
export async function copyToClipboardWithResult(text: string): Promise<CopyToClipboardResult> {
	const result = await copyToClipboardWithDelivery(text);
	return result.ok ? { ok: true } : result;
}

export type ClipboardDeliveryResult = { ok: true; delivery: "copied" | "requested" } | { ok: false; error: string };

async function requestTerminalClipboard(text: string): Promise<boolean> {
	if (!process.stdout.isTTY) return false;
	return new Promise<boolean>(resolve => {
		const finish = (accepted: boolean) => {
			// A failed write callback can precede the stream's error event.
			if (accepted) process.stdout.off("error", onError);
			else setImmediate(() => process.stdout.off("error", onError));
			resolve(accepted);
		};
		const onError = () => finish(false);
		process.stdout.on("error", onError);
		try {
			process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`, error => finish(!error));
		} catch {
			finish(false);
		}
	});
}

/** OSC 52 has no delivery acknowledgement; only a completed native copy confirms delivery. */
export async function copyToClipboardWithDelivery(text: string, html?: string): Promise<ClipboardDeliveryResult> {
	const env = process.env;
	// In direct local Ghostty both writers target the same macOS pasteboard.
	const nativeFirst =
		process.platform === "darwin" &&
		process.stdout.isTTY &&
		forwardsTerminalCopyShortcut(env) &&
		!(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY || env.MOSH_IP || env.MOSH_PORT);
	const osc52Accepted = !nativeFirst && (await requestTerminalClipboard(text));

	// Also try native tools (best effort for local sessions)
	try {
		if (process.env.TERMUX_VERSION) {
			try {
				execSync("termux-clipboard-set", { input: text, timeout: 5000 });
				return { ok: true, delivery: "copied" };
			} catch {
				// Fall through to native
			}
		}

		await native.copyToClipboard(text, html);
		return { ok: true, delivery: "copied" };
	} catch (error) {
		if (osc52Accepted || (nativeFirst && (await requestTerminalClipboard(text)))) {
			return { ok: true, delivery: "requested" };
		}
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Read an image from the system clipboard.
 *
 * Returns null on Termux (no image clipboard support) or when no display
 * server is available (headless/SSH without forwarding).
 *
 * @returns PNG payload or null when no image is available.
 */
export async function readImageFromClipboard(): Promise<ClipboardImage | null> {
	if (process.env.TERMUX_VERSION) {
		return null;
	}

	if (!hasDisplay) {
		return null;
	}

	return (await native.readImageFromClipboard()) ?? null;
}
