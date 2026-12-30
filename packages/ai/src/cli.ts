#!/usr/bin/env bun
import * as readline from "node:readline";
import { Writable } from "node:stream";
import { AuthCredentialStore } from "./auth-storage";
import { loginKagi } from "./utils/oauth/kagi";
import { loginParallel } from "./utils/oauth/parallel";
import { loginTavily } from "./utils/oauth/tavily";

const providers = {
	kagi: "Kagi",
	tavily: "Tavily",
	parallel: "Parallel",
} as const;
type IntegrationProvider = keyof typeof providers;

function isIntegrationProvider(id: string): id is IntegrationProvider {
	return Object.hasOwn(providers, id);
}

function prompt(rl: readline.Interface, question: string): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const input = process.stdin as NodeJS.ReadStream;
	const supportsRawMode = input.isTTY && typeof input.setRawMode === "function";
	const wasRaw = supportsRawMode ? input.isRaw : false;
	let settled = false;

	const cleanup = () => {
		rl.off("SIGINT", onSigint);
		rl.off("close", cancel);
		if (supportsRawMode) {
			input.off("keypress", onKeypress);
			input.setRawMode?.(wasRaw);
		}
	};

	const finish = (result: () => void) => {
		if (settled) return;
		settled = true;
		cleanup();
		result();
	};

	const cancel = () => {
		finish(() => reject(new Error("Login cancelled")));
	};

	const onSigint = () => {
		cancel();
	};

	const onKeypress = (_str: string, key: readline.Key) => {
		if (key.name === "escape" || (key.ctrl && key.name === "c")) {
			cancel();
			rl.close();
		}
	};

	if (supportsRawMode) {
		readline.emitKeypressEvents(input, rl);
		input.setRawMode(true);
		input.on("keypress", onKeypress);
	}

	rl.once("SIGINT", onSigint);
	rl.once("close", cancel);
	rl.question(question, answer => {
		finish(() => resolve(answer));
	});
	return promise;
}

async function selectProvider(ids: IntegrationProvider[]): Promise<IntegrationProvider> {
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	try {
		for (const [index, id] of ids.entries()) {
			console.log(`  ${index + 1}. ${providers[id]}`);
		}
		const choice = await prompt(rl, `Enter number (1-${ids.length}): `);
		const selected = ids[Number(choice) - 1];
		if (!selected) throw new Error("Invalid selection");
		return selected;
	} finally {
		rl.close();
	}
}

async function login(provider: IntegrationProvider): Promise<void> {
	let muted = false;
	const output = new Writable({
		write(chunk, _encoding, done) {
			if (!muted) process.stdout.write(chunk);
			done();
		},
	});
	const rl = readline.createInterface({ input: process.stdin, output, terminal: process.stdout.isTTY });
	try {
		const authorize = {
			onAuth({ url, instructions }: { url: string; instructions?: string }) {
				console.log(`\nOpen this URL in your browser:\n${url}`);
				if (instructions) console.log(instructions);
			},
			async onPrompt(request: { message: string; placeholder?: string }) {
				const question = `${request.message}${request.placeholder ? ` (${request.placeholder})` : ""}: `;
				process.stdout.write(question);
				muted = true;
				try {
					return await prompt(rl, "");
				} finally {
					muted = false;
					process.stdout.write("\n");
				}
			},
		};
		const apiKey = await { kagi: loginKagi, tavily: loginTavily, parallel: loginParallel }[provider](authorize);
		const storage = await AuthCredentialStore.open();
		try {
			storage.saveApiKey(provider, apiKey);
			console.log(`API key saved for ${providers[provider]}.`);
		} finally {
			storage.close();
		}
	} finally {
		rl.close();
	}
}

async function main(): Promise<void> {
	const [command, target] = process.argv.slice(2);
	const ids = Object.keys(providers).filter(isIntegrationProvider);
	if (!command || command === "help" || command === "--help" || command === "-h") {
		console.log(`Usage: bunx @f5-sales-demo/pi-ai <command> [integration]

Commands:
  login [integration]   Connect a search integration
  logout [integration]  Remove a saved search integration credential
  status                Show saved search integrations
  list                  List available search integrations

Integrations: ${ids.join(", ")}
Manage model providers with /model or xcsh models.`);
		return;
	}
	if (command === "list") {
		for (const id of ids) console.log(`  ${id.padEnd(20)} ${providers[id]}`);
		return;
	}
	if (command !== "login" && command !== "logout" && command !== "status") {
		throw new Error(`Unknown command: ${command}`);
	}
	if (target !== undefined && !isIntegrationProvider(target)) {
		throw new Error("Unknown search integration. Manage model providers with /model or xcsh models.");
	}
	if (command === "login") {
		await login(target ?? (await selectProvider(ids)));
		return;
	}

	const storage = await AuthCredentialStore.open();
	try {
		const saved = storage.listProviders().filter(isIntegrationProvider);
		if (!saved.length && target === undefined) {
			console.log("No search integration credentials stored.");
			return;
		}
		if (command === "status") {
			for (const id of saved) console.log(`  ${id.padEnd(20)} (api key)`);
			return;
		}
		const provider = target ?? (await selectProvider(saved));
		if (!saved.includes(provider)) throw new Error(`No saved credential for ${provider}`);
		storage.deleteProvider(provider);
		console.log(`Removed saved credential for ${providers[provider]}.`);
	} finally {
		storage.close();
	}
}

main().catch(error => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
