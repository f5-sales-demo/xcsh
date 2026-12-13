import * as fs from "node:fs";
import { getGpuCachePath } from "@f5-sales-demo/pi-utils";

function parseWmicTable(output: string, header: string): string | null {
	const lines = output
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
	const filtered = lines.filter(line => line.toLowerCase() !== header.toLowerCase());
	return filtered[0] ?? null;
}

async function runGpuProbe(command: string[], signal?: AbortSignal): Promise<string | null> {
	signal?.throwIfAborted();
	try {
		const child = Bun.spawn(command, {
			signal,
			killSignal: "SIGKILL",
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		});
		const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		signal?.throwIfAborted();
		return exitCode === 0 ? output : null;
	} catch (error) {
		if (signal?.aborted) throw signal.reason ?? error;
		return null;
	}
}

async function getGpuModel(signal?: AbortSignal): Promise<string | null> {
	switch (process.platform) {
		case "win32": {
			const output = await runGpuProbe(["wmic", "path", "win32_VideoController", "get", "name"], signal);
			return output ? parseWmicTable(output, "Name") : null;
		}
		case "linux": {
			const output = await runGpuProbe(["lspci"], signal);
			if (!output) return null;
			const gpus: Array<{ name: string; priority: number }> = [];
			for (const line of output.split("\n")) {
				if (!/(VGA|3D|Display)/i.test(line)) continue;
				const parts = line.split(":");
				const name = parts.length > 1 ? parts.slice(1).join(":").trim() : line.trim();
				const nameLower = name.toLowerCase();
				// Skip BMC/server management adapters
				if (/aspeed|matrox g200|mgag200/i.test(name)) continue;
				// Prioritize discrete GPUs
				let priority = 0;
				if (
					nameLower.includes("nvidia") ||
					nameLower.includes("geforce") ||
					nameLower.includes("quadro") ||
					nameLower.includes("rtx")
				) {
					priority = 3;
				} else if (nameLower.includes("amd") || nameLower.includes("radeon") || nameLower.includes("rx ")) {
					priority = 3;
				} else if (nameLower.includes("intel")) {
					priority = 1;
				} else {
					priority = 2;
				}
				gpus.push({ name, priority });
			}
			if (gpus.length === 0) return null;
			gpus.sort((a, b) => b.priority - a.priority);
			return gpus[0].name;
		}
		default:
			return null;
	}
}

/** Cached system info structure */
interface GpuCache {
	gpu: string;
}

function getSystemInfoCachePath(): string {
	return getGpuCachePath();
}

export async function loadGpuCache(signal?: AbortSignal): Promise<GpuCache | null> {
	try {
		const cachePath = getSystemInfoCachePath();
		const content = await fs.promises.readFile(cachePath, { encoding: "utf8", signal });
		return JSON.parse(content) as GpuCache;
	} catch (error) {
		if (signal?.aborted) throw signal.reason ?? error;
		return null;
	}
}

async function saveGpuCache(info: GpuCache, signal?: AbortSignal): Promise<void> {
	try {
		const cachePath = getSystemInfoCachePath();
		await fs.promises.writeFile(cachePath, JSON.stringify(info, null, "\t"), { signal });
	} catch (error) {
		if (signal?.aborted) throw signal.reason ?? error;
		// Silently ignore cache write failures
	}
}

export async function collectGpu(signal?: AbortSignal): Promise<string | undefined> {
	const gpu = await getGpuModel(signal);
	if (gpu) {
		await saveGpuCache({ gpu }, signal);
	}
	return gpu ?? undefined;
}
