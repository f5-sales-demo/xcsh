import { describe, expect, test } from "bun:test";
import {
	isOfficeServiceCommand,
	recycleOfficeServe,
	type ServeLifecycleDeps,
	supersedeStaleServe,
} from "../../src/browser/office-serve-lifecycle";

/**
 * Build deps where `pidListeningOn` returns each element of `pids` on successive
 * calls (last value repeats). `signal` records calls; `isOfficeServe` is fixed.
 */
function fakeDeps(pids: number[], isOffice: boolean) {
	const signalled: Array<{ pid: number; sig: string }> = [];
	let i = 0;
	const deps: ServeLifecycleDeps = {
		pidListeningOn: () => pids[Math.min(i++, pids.length - 1)] ?? 0,
		isOfficeServe: () => isOffice,
		signal: (pid, sig) => signalled.push({ pid, sig: String(sig) }),
		sleep: async () => {},
	};
	return { deps, signalled };
}

describe("supersedeStaleServe", () => {
	test("no holder → no-op, nothing signalled", async () => {
		const { deps, signalled } = fakeDeps([0], true);
		const r = await supersedeStaleServe(8444, deps);
		expect(r).toEqual({ superseded: false });
		expect(signalled).toHaveLength(0);
	});

	test("a stale office serve → SIGTERM, waits for the port to free, reports superseded", async () => {
		// First probe finds PID 9739 (holder); after the signal the port frees (0).
		const { deps, signalled } = fakeDeps([9739, 9739, 0], true);
		const r = await supersedeStaleServe(8444, deps);
		expect(r).toEqual({ superseded: true, pid: 9739 });
		expect(signalled).toEqual([{ pid: 9739, sig: "SIGTERM" }]);
	});

	test("a NON-office holder is reported and NEVER signalled", async () => {
		const { deps, signalled } = fakeDeps([4321], false);
		await expect(supersedeStaleServe(8444, deps)).rejects.toThrow(/isn't a verified xcsh Office service/);
		expect(signalled).toHaveLength(0);
	});

	test("a holder that never releases the port → timeout error (after signalling)", async () => {
		const { deps, signalled } = fakeDeps([9739], true); // always the same pid
		await expect(supersedeStaleServe(8444, deps)).rejects.toThrow(/release port 8444/);
		expect(signalled).toEqual([{ pid: 9739, sig: "SIGTERM" }]);
	});
});

describe("recycleOfficeServe", () => {
	test("no serve running → clear no-op message, nothing signalled", async () => {
		const { deps, signalled } = fakeDeps([0], true);
		const msg = await recycleOfficeServe(8444, deps);
		expect(msg).toMatch(/No xcsh Office service is running/i);
		expect(signalled).toHaveLength(0);
	});

	test("a running office serve → SIGTERM + confirmation once the port frees", async () => {
		const { deps, signalled } = fakeDeps([9739, 0], true);
		const msg = await recycleOfficeServe(8444, deps);
		expect(msg).toMatch(/Stopped the xcsh Office service/i);
		expect(signalled).toEqual([{ pid: 9739, sig: "SIGTERM" }]);
	});

	test("a foreign holder is left alone (not signalled)", async () => {
		const { deps, signalled } = fakeDeps([4321], false);
		const msg = await recycleOfficeServe(8444, deps);
		expect(msg).toMatch(/isn't a verified xcsh Office service/i);
		expect(signalled).toHaveLength(0);
	});
});

describe("Office service process identity", () => {
	test("accepts the compiled serve and sideload launch paths", () => {
		const executable = "/opt/homebrew/Caskroom/xcsh/25.10.0/xcsh";
		expect(isOfficeServiceCommand(executable, "/opt/homebrew/bin/xcsh office serve")).toBe(true);
		expect(isOfficeServiceCommand(executable, "xcsh office sideload powerpoint")).toBe(true);
		expect(isOfficeServiceCommand(executable, "xcsh office sideload")).toBe(true);
	});

	test("accepts the xcsh source entry point under Bun", () => {
		const executable = "/opt/homebrew/bin/bun";
		expect(
			isOfficeServiceCommand(
				executable,
				"bun --preload ./scripts/dev-vertex-credentials.ts packages/coding-agent/src/cli.ts office sideload word",
			),
		).toBe(true);
	});

	test("rejects incidental arguments, other binaries, and other xcsh commands", () => {
		expect(isOfficeServiceCommand("/bin/sleep", "xcsh office serve")).toBe(false);
		expect(isOfficeServiceCommand("/tmp/xcsh-helper", "xcsh-helper office sideload excel")).toBe(false);
		expect(isOfficeServiceCommand("/opt/homebrew/bin/xcsh", 'xcsh -p "office serve"')).toBe(false);
		expect(isOfficeServiceCommand("/opt/homebrew/bin/bun", "bun /tmp/other.ts office serve")).toBe(false);
		expect(isOfficeServiceCommand("/opt/homebrew/bin/xcsh", "xcsh office recycle")).toBe(false);
	});
});
