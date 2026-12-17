import { randomBytes } from "node:crypto";
import { killTree, sanitizeText } from "@f5-sales-demo/pi-natives";
import { DEFAULT_MAX_BYTES, OutputSink, TailBuffer } from "../session/streaming-output";
import { bundledOneShotPython, type OneShotRuntime } from "./bundled-python";
import type { PythonResult } from "./executor";
import { filterEnv } from "./runtime";

export function startOneShotPython(runtime: OneShotRuntime, cwd: string, signal: AbortSignal) {
	const token = randomBytes(16).toString("hex");
	const marker = `\x1e${token}`;
	const child = Bun.spawn([runtime.executable, "-I", "-B", "-u", "-X", "utf8", runtime.worker], {
		cwd,
		env: Object.fromEntries(
			Object.entries(filterEnv(process.env)).filter(([key]) => !/^(?:PI_|PYTHON|CONDA_|VIRTUAL_ENV)/i.test(key)),
		),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		windowsHide: true,
	});
	const stop = () => {
		if (child.exitCode !== null) return;
		try {
			killTree(child.pid, 9);
		} catch {
			// Direct termination is also attempted when process tree inspection fails.
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
		}
	};
	signal.addEventListener("abort", stop, { once: true });
	if (signal.aborted) stop();
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	child.stdin.write(`${token}\n`);
	return {
		async execute(
			code: string,
			onChunk: (chunk: string) => void,
			mask?: (text: string) => string,
		): Promise<Pick<PythonResult, "output" | "cancelled" | "exitCode" | "displayOutputs">> {
			const tail = new TailBuffer(DEFAULT_MAX_BYTES);
			let remaining = "";
			const output = (chunk: string) => {
				tail.append(chunk);
				onChunk(chunk);
			};
			try {
				child.stdin.write(`${JSON.stringify(code)}\n`);
				child.stdin.flush();
				for (;;) {
					const part = await reader.read();
					signal.throwIfAborted();
					if (part.done) {
						output(remaining + decoder.decode());
						throw Error(`Bundled Python exited unexpectedly (code ${await child.exited}).`);
					}
					remaining += decoder.decode(part.value, { stream: true });
					const index = remaining.indexOf(marker);
					if (index >= 0 && remaining.length > index + marker.length) {
						output(remaining.slice(0, index));
						const text = sanitizeText(tail.text());
						return {
							output: mask ? mask(text) : text,
							cancelled: false,
							exitCode: remaining[index + marker.length] === "0" ? 0 : 1,
							displayOutputs: [],
						};
					}
					const safe = index >= 0 ? index : Math.max(0, remaining.length - marker.length);
					if (safe > 0) {
						output(remaining.slice(0, safe));
						remaining = remaining.slice(safe);
					}
				}
			} catch (error) {
				if (!signal.aborted) throw error;
				return { output: "Command aborted", cancelled: true, exitCode: undefined, displayOutputs: [] };
			}
		},
		async close() {
			signal.removeEventListener("abort", stop);
			stop();
			await reader.cancel().catch(() => {});
			await child.exited;
		},
	};
}

export async function executeOneShotPython(
	code: string,
	cwd: string,
	signal: AbortSignal,
	onChunk?: (chunk: string) => void,
): Promise<PythonResult> {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
	const runtime = await bundledOneShotPython();
	deadline.throwIfAborted();
	const worker = startOneShotPython(runtime, cwd, deadline);
	const sink = new OutputSink({ onChunk });
	try {
		const result = await worker.execute(code, chunk => sink.push(chunk));
		const summary = await sink.dump();
		return {
			...summary,
			...result,
			output: result.cancelled ? result.output : summary.output,
			stdinRequested: false,
		};
	} finally {
		await worker.close();
	}
}
