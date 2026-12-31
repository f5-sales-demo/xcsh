import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, type Context, getBundledModel, type Model } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { Settings } from "../src/config/settings";
import { MachineProfileService } from "../src/person-profile/machine-profile";
import { PersonProfileService } from "../src/person-profile/service";
import { createAgentSessionFixture } from "../src/sdk";
import { AuthStorage } from "../src/session/auth-storage";
import { serializeConversationForSummary } from "../src/session/compaction/utils";
import {
	exactIdentityIntent,
	identityShortlist,
	localIdentityAnswer,
	parseIdentityIntent,
	profileLearning,
} from "../src/session/local-identity";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import development from "./fixtures/identity-development.json";
import holdout from "./fixtures/identity-holdout.json";

const model = getBundledModel("openai", "gpt-4o-mini");
const privateName = "Synthetic Namefixture";
const privateEmail = "startup-profile-marker@example.test";
const origin = "https://identity-fixture.example.test";

for (const [cohort, cases] of Object.entries({ development, holdout })) {
	test(`preserves the frozen ${cohort} identity routing cases`, () => {
		for (const entry of cases) {
			const exact = exactIdentityIntent(entry.question)?.field;
			if ("field" in entry) {
				expect<string | undefined>(exact).toBe(entry.field);
			} else {
				expect(exact).toBeUndefined();
				const shortlist = identityShortlist(entry.question);
				if ("eligible" in entry) expect(shortlist).toContain(entry.eligible as (typeof shortlist)[number]);
				else expect(shortlist).toEqual([]);
			}
		}
	});
}

function reply(selected: Model, text: string | AssistantMessage["content"]) {
	const stream = new AssistantMessageEventStream();
	const stopReason = typeof text === "string" ? "stop" : "toolUse";
	stream.push({
		type: "done",
		reason: stopReason,
		message: {
			role: "assistant",
			api: selected.api,
			provider: selected.provider,
			model: selected.id,
			content: typeof text === "string" ? [{ type: "text", text }] : text,
			stopReason,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		},
	});
	return stream;
}

async function fixture(
	run: (args: {
		session: Awaited<ReturnType<typeof createAgentSessionFixture>>["session"];
		person: PersonProfileService;
		machine: MachineProfileService;
		manager: SessionManager;
		answers: string[];
	}) => Promise<void>,
	options: {
		toolNames?: string[];
		person?: (path: string) => PersonProfileService;
		discovery?: boolean;
		inputReady?: Promise<void>;
	} = {},
) {
	const cwd = await mkdtemp(join(tmpdir(), "xcsh-local-identity-"));
	const person = options.person?.(join(cwd, "user.json")) ?? new PersonProfileService(join(cwd, "user.json"));
	const machine = new MachineProfileService(join(cwd, "machine.json"), async () => ({ gpu: "Synthetic GPU" }));
	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	const auth = await AuthStorage.create(join(cwd, "auth.db"));
	auth.setRuntimeApiKey("openai", "synthetic-model-key");
	const settings = Settings.isolated({
		"bash.environment": { XCSH_API_URL: origin, XCSH_API_TOKEN: "synthetic-account-key" },
		"retry.enabled": false,
	});
	let active: Awaited<ReturnType<typeof createAgentSessionFixture>>["session"] | undefined;
	try {
		const { session } = await createAgentSessionFixture({
			cwd,
			agentDir: cwd,
			settings,
			authStorage: auth,
			sessionManager: manager,
			model,
			personProfileService: person,
			machineProfileService: machine,
			profileDiscovery: options.discovery,
			inputReady: options.inputReady,
			toolNames: options.toolNames ?? ["read", "person_profile", "machine_profile", "xcsh_api"],
			skipPythonPreflight: true,
			enableLsp: false,
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
		});
		active = session;
		const answers: string[] = [];
		session.subscribe(event => {
			const answer = localIdentityAnswer(event);
			if (answer !== undefined) answers.push(answer);
		});
		await run({ session, person, machine, manager, answers });
	} finally {
		await active?.dispose();
		await rm(cwd, { recursive: true, force: true });
	}
}

test("exact local turns use current snapshots, keep private values out of journal and model history", async () => {
	await fixture(async ({ session, person, machine, manager, answers }) => {
		const requests: Context[] = [];
		session.agent.streamFn = (selected, context) => {
			requests.push(context);
			return reply(selected, "ORDINARY");
		};
		const auth = spyOn(session.modelRegistry, "getApiKey");
		try {
			await session.prompt("Who are you?");
			await session.prompt("Who am I?");
			await person.update({ givenName: "Synthetic", familyName: "Namefixture", email: privateEmail }, 0);
			await session.prompt("What do you know about me?");
			await session.prompt("What is my GPU?");
			await machine.refresh();
			const profile = await machine.get();
			await writeFile(machine.path, JSON.stringify({ ...profile, collectedAt: "2020-01-01T00:00:00.000Z" }));
			await session.prompt("What is my GPU?");
			await session.prompt("Who am I logged in as?");
			await session.prompt("What model are you?");
			const newModel = getBundledModel("openai", "gpt-4o");
			if (!newModel) throw new Error("Missing fixture model");
			session.agent.setModel(newModel);
			await session.prompt("What model are you?");
			expect(auth).not.toHaveBeenCalled();
			expect(requests).toHaveLength(0);
			expect(answers).toEqual([
				expect.stringContaining("I’m xcsh"),
				"I have no saved personal facts about you yet.",
				expect.stringContaining(privateName),
				expect.stringContaining("No GPU"),
				expect.stringContaining("Synthetic GPU (stale observation)"),
				expect.stringContaining("Do you mean"),
				expect.stringContaining("gpt-4o-mini"),
				"The active model is openai/gpt-4o.",
			]);

			await session.prompt("Summarize the transport in one sentence.");
			expect(requests).toHaveLength(1);
			expect(JSON.stringify(requests[0])).not.toContain(privateEmail);
			expect(JSON.stringify(requests[0])).not.toContain(privateName);
			const journal = await readFile(manager.getSessionFile()!, "utf8");
			expect(journal).toContain("xcsh-local-identity");
			expect(journal).not.toContain(privateEmail);
			expect(journal).not.toContain(privateName);
			const compactionInput = serializeConversationForSummary(convertToLlm(manager.buildSessionContext().messages));
			expect(compactionInput).not.toContain(privateEmail);
			expect(compactionInput).not.toContain(privateName);
		} finally {
			auth.mockRestore();
		}
	});
});

test("shows saved linked accounts and plugin details using the private Person path", async () => {
	await fixture(async ({ session, person, manager, answers }) => {
		const requests: Context[] = [];
		session.agent.streamFn = (selected, context) => {
			requests.push(context);
			return reply(selected, "ORDINARY");
		};
		const username = "synthetic-linked-user";
		const company = "Synthetic Company";
		person.registerProfileCollector(
			{
				id: "github",
				name: "GitHub",
				available: async () => true,
				collect: async () => ({
					facts: {
						accounts: [
							{ provider: "github", identifier: "42", username, principalType: "user" },
							{ provider: "github", identifier: "43", username: "synthetic-bot", principalType: "service" },
						],
						additionalProperty: [{ propertyID: "github_company", name: "GitHub company", value: company }],
					},
					observations: [],
				}),
			},
			"synthetic-integration",
		);
		await person.refresh(["github"]);
		await session.prompt("Show me my personal profile.");
		expect(answers[0]).toContain(`github: ${username}`);
		expect(answers[0]).toContain(`GitHub company: ${company} (observed)`);
		await session.prompt("Show my linked accounts.");
		expect(answers[1]).toContain("github: synthetic-bot (service)");
		expect(answers[1]).not.toContain(company);
		expect(requests).toHaveLength(0);

		await person.forget([], undefined, undefined, undefined, ["github_company"]);
		await person.refresh(["github"]);
		await session.prompt("What do you know about me?");
		expect(answers[2]).toContain(username);
		expect(answers[2]).not.toContain(company);

		await session.prompt("Summarize the transport in one sentence.");
		const journal = await readFile(manager.getSessionFile()!, "utf8");
		for (const value of [username, company]) {
			expect(JSON.stringify(requests)).not.toContain(value);
			expect(journal).not.toContain(value);
		}
	});
});

test("deduplicates visible linked account rows before applying the summary limit", async () => {
	await fixture(async ({ session, person, answers }) => {
		const saved = await person.update({
			accounts: [
				{ provider: "github", identifier: "1", username: "Fixture@Example.TEST", principalType: "user" },
				{
					provider: "github",
					identifier: "1",
					username: "fixture@example.test",
					tenantId: "2",
					principalType: "user",
				},
				{ provider: "github", identifier: "3", username: "fixture@example.test", principalType: "service" },
				{ provider: "gitlab", identifier: "4", username: "fixture@example.test", principalType: "user" },
				{ provider: "github", identifier: "5", username: "fixture-next", principalType: "user" },
				{ provider: "github", identifier: "6", username: "fixture-fifth", principalType: "user" },
				{ provider: "github", identifier: "7", username: "fixture-sixth", principalType: "user" },
			],
		});
		expect(saved.facts.accounts).toHaveLength(7);
		await session.prompt("Show my personal profile.");
		expect(answers[0]).toBe(
			[
				"Linked accounts:",
				"- github: fixture@example.test",
				"- github: fixture@example.test (service)",
				"- gitlab: fixture@example.test",
				"- github: fixture-next",
				"- github: fixture-fifth",
				"- 1 more saved accounts",
			].join("\n"),
		);
		await session.prompt("Show my linked accounts.");
		expect(answers[1]).toBe(answers[0].replace("- 1 more saved accounts", "- github: fixture-sixth"));
		expect((await person.get()).facts.accounts).toHaveLength(7);
	});
});

test("identifies the authenticated XC principal without adding it to the person profile", async () => {
	await fixture(async ({ session, person, answers }) => {
		const requests: { pathname: string; token: string | null }[] = [];
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | Request | URL, init?: RequestInit) => {
					const url = new URL(input instanceof Request ? input.url : input);
					requests.push({ pathname: url.pathname, token: new Headers(init?.headers).get("Authorization") });
					return Response.json({ type: "USER", name: privateEmail });
				},
				{ preconnect() {} },
			),
		);
		try {
			await session.prompt("Who am I in F5 XC?");
			expect(answers[0]).toContain(privateEmail);
			expect(requests).toEqual([
				{
					pathname: "/api/web/custom/namespaces/system/whoami",
					token: "APIToken synthetic-account-key",
				},
			]);
			expect((await person.get()).state).toBe("empty");
		} finally {
			fetch.mockRestore();
		}
	});
});

test("a standalone saved-name question displays the value without using a classifier or journal", async () => {
	await fixture(async ({ session, person, manager, answers }) => {
		await person.update({ givenName: privateName }, 0);
		const stream = spyOn(session.agent, "streamFn");
		try {
			await session.prompt("Could you remind me of the name you have on my profile?");
			expect(answers).toEqual([expect.stringContaining(privateName)]);
			expect(stream).not.toHaveBeenCalled();
			const journal = await readFile(manager.getSessionFile()!, "utf8");
			expect(journal).not.toContain(privateName);
		} finally {
			stream.mockRestore();
		}
	});
});

test("one classifier request handles a paraphrase and value placeholders are resolved only in display", async () => {
	await fixture(async ({ session, person, answers }) => {
		await person.update({ email: privateEmail }, 0);
		const calls: { context: Context; maxRetries?: number }[] = [];
		const responses = [
			'{"field":"email","action":"read"}',
			'{"field":"email","action":"reason"}',
			"Contact XCSH_PROFILE_VALUE for details.",
			'{"field":"os","action":"reason"}',
			"Platform-dependent answer.",
			"ORDINARY",
		];
		session.agent.streamFn = (selected, context, options) => {
			calls.push({ context, maxRetries: options?.maxRetries });
			return reply(selected, responses.shift()!);
		};
		await session.prompt("Could you tell me the email you have on my profile?");
		expect(answers[0]).toContain(privateEmail);
		expect(calls).toHaveLength(1);
		await session.prompt("Draft a contact sentence using my email.");
		expect(answers[1]).toBe(`Contact ${privateEmail} for details.`);
		await session.prompt("Based on my operating system, which package manager should I use?");
		expect(answers[2]).toBe("Platform-dependent answer.");
		await session.prompt("Explain how a queue works.");
		expect(calls).toHaveLength(6);
		expect(calls.slice(0, 5).every(call => call.maxRetries === 0)).toBe(true);
		expect(JSON.stringify(calls)).not.toContain(privateEmail);
		expect(JSON.stringify(calls[2])).toContain("XCSH_PROFILE_VALUE");
		expect(JSON.stringify(calls[4])).toContain(process.platform);
	});
});

test("shared product answers and saved languages stay local, including provenance and missing fields", async () => {
	await fixture(async ({ session, person, manager, answers }) => {
		const stream = spyOn(session.agent, "streamFn");
		try {
			await person.update({ preferredLanguage: "Synthetic language" }, 0);
			await person.observe(
				[
					{
						field: "knowsLanguage",
						value: ["Observed language"],
						source: "fixture",
						kind: "observed",
						observedAt: "2025-01-01T00:00:00.000Z",
					},
				],
				1,
			);
			await session.prompt("What is your mission?");
			await session.prompt("What can you do?");
			await session.prompt("How do you work?");
			await session.prompt("What is my preferred language?");
			await session.prompt("What languages do I know?");
			await session.prompt("What is my occupation?");
			expect(answers).toEqual([
				expect.stringContaining("sales engineers"),
				expect.stringContaining("F5 XC"),
				expect.stringContaining("approval"),
				"Preferred language: Synthetic language",
				"Languages: Observed language (observed)",
				expect.stringContaining("no saved job title"),
			]);
			expect(stream).not.toHaveBeenCalled();
			const journal = await readFile(manager.getSessionFile()!, "utf8");
			expect(journal).not.toContain("Synthetic language");
			expect(journal).not.toContain("Observed language");
		} finally {
			stream.mockRestore();
		}
	});
});

test("model-facing profile protocol reads and tools return value-free results", async () => {
	await fixture(async ({ session, person, machine, manager }) => {
		await person.update({ email: privateEmail }, 0);
		await machine.refresh();
		const read = session.getPreparedTool("read")!;
		for (const [path, secret] of [
			["xcsh://user", privateEmail],
			["xcsh://computer/", "Synthetic GPU"],
		]) {
			const result = await read.execute("explicit", { path });
			expect(JSON.stringify(result)).not.toContain(secret);
			expect(JSON.stringify(result)).toContain("local");
		}
		for (const [name, secret] of [
			["person_profile", privateEmail],
			["machine_profile", "Synthetic GPU"],
		]) {
			const result = await session.getPreparedTool(name)!.execute("explicit", { action: "get" });
			expect(JSON.stringify(result)).not.toContain(secret);
			expect(result.details).toHaveProperty("revision", 1);
		}
		const schema = await read.execute("schema", { path: "xcsh://user/schema" });
		expect(JSON.stringify(schema.content)).toContain("preferredLanguage");
		await expect(read.execute("query", { path: "xcsh://user?refresh=true" })).rejects.toThrow(
			"Unsupported person profile route",
		);
		const contexts: Context[] = [];
		session.agent.streamFn = (selected, context) => {
			contexts.push(context);
			return contexts.length === 1
				? reply(selected, [
						{ type: "toolCall", id: "profile-read", name: "read", arguments: { path: "xcsh://user" } },
					])
				: reply(selected, "DISPLAY_LOCALLY");
		};
		await session.prompt("Use the read tool on xcsh://user.");
		expect(contexts).toHaveLength(2);
		expect(JSON.stringify(contexts[1])).toContain("Profile values are available in the local identity display");
		expect(JSON.stringify(contexts)).not.toContain(privateEmail);
		const journal = await readFile(manager.getSessionFile()!, "utf8");
		expect(journal).toContain("Profile values are available in the local identity display");
		expect(journal).not.toContain(privateEmail);
	});
});

test("foreground profile reads complete while configured discovery is still running", async () => {
	const input = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await fixture(
		async ({ session, person, answers }) => {
			const profile = await person.update({ givenName: "Synthetic" }, 0);
			await writeFile(
				person.path,
				JSON.stringify({ ...profile, discoveryMode: "configured", configuredSources: ["slow"] }),
			);
			input.resolve();
			try {
				await entered.promise;
				const times: number[] = [];
				for (let i = 0; i < 20; i++) {
					const start = performance.now();
					await session.prompt("What is my name?");
					times.push(performance.now() - start);
				}
				const p95 = times.sort((a, b) => a - b)[18];
				if (process.env.XCSH_STARTUP_MEASURE === "1")
					console.log(JSON.stringify({ warmLookupP95Ms: p95, samples: times.length }));
				expect(p95).toBeLessThan(250);
				expect(answers).toHaveLength(20);
				expect(answers[0]).toContain("Synthetic");
			} finally {
				release.resolve();
			}
		},
		{
			discovery: true,
			inputReady: input.promise,
			person: path => {
				const person = new PersonProfileService(path);
				person.registerProfileCollector({
					id: "slow",
					name: "Slow fixture",
					available: async () => true,
					collect: async () => {
						entered.resolve();
						await release.promise;
						return { facts: { givenName: "Observedfixture" }, observations: [] };
					},
				});
				return person;
			},
		},
	);
});

test("invalid or disabled stores fail closed, and a cancelled lookup emits no answer", async () => {
	await fixture(async ({ session, person, machine, answers }) => {
		await writeFile(person.path, "{broken", { mode: 0o600 });
		await session.prompt("Who am I?");
		expect(answers[0]).toContain("unavailable");
		const pending = Promise.withResolvers<Awaited<ReturnType<MachineProfileService["get"]>>>();
		const entered = Promise.withResolvers<void>();
		const read = spyOn(machine, "get").mockImplementation(() => {
			entered.resolve();
			return pending.promise;
		});
		const outcomes: string[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "turn_phase" && event.outcome) outcomes.push(event.outcome);
		});
		try {
			const controller = new AbortController();
			const task = session.prompt("What is my GPU?", { signal: controller.signal });
			await entered.promise;
			controller.abort();
			await task;
			expect(answers).toHaveLength(1);
			expect(outcomes).toEqual(["interrupted"]);
		} finally {
			unsubscribe();
			read.mockRestore();
		}
	});
	await fixture(
		async ({ session, person, answers }) => {
			const read = spyOn(person, "get");
			try {
				await session.prompt("What is my email?");
				expect(read).not.toHaveBeenCalled();
				expect(answers[0]).toContain("unavailable");
			} finally {
				read.mockRestore();
			}
		},
		{ toolNames: [] },
	);
});

test("only narrowly admitted person evidence is learned with provenance", async () => {
	expect(profileLearning('He said "My first name is Fake."')).toBeUndefined();
	expect(profileLearning("If my first name is Fake")).toBeUndefined();
	expect(profileLearning("My full name is Fake, for example.")).toBeUndefined();
	expect(exactIdentityIntent("What is my OS?")).toEqual({ field: "os" });
	expect(exactIdentityIntent("What is your version?")).toEqual({ field: "version" });
	expect(exactIdentityIntent("Who are you, and list the files?")).toBeUndefined();
	expect(identityShortlist("Implement a database migration.")).toHaveLength(0);
	expect(identityShortlist("What operating system does this Dockerfile target?")).toHaveLength(0);
	expect(parseIdentityIntent('{"field":"account","action":"read"}', ["email"])).toBeUndefined();

	await fixture(async ({ session, person }) => {
		const saved = Promise.withResolvers<void>();
		const update = person.update.bind(person);
		const wrapped = spyOn(person, "update").mockImplementation(async (...args) => {
			const profile = await update(...args);
			saved.resolve();
			return profile;
		});
		session.agent.streamFn = selected => reply(selected, "OK");
		try {
			await session.prompt("Actually, my first name is Synthetic.");
			await saved.promise;
			expect((await person.get()).provenance.givenName?.owner).toBe("user");
			expect((await person.get()).facts.givenName).toBe("Synthetic");
			await session.prompt("My first name is Otherfixture.", { attribution: "agent" });
			expect(wrapped).toHaveBeenCalledTimes(1);
		} finally {
			wrapped.mockRestore();
		}
	});
});

test("cold lookups serve an empty profile before a store has been created", async () => {
	await fixture(async ({ session, person, answers }) => {
		const times: number[] = [];
		for (let i = 0; i < 20; i++) {
			const start = performance.now();
			await session.prompt("Who am I?");
			times.push(performance.now() - start);
		}
		const p95 = times.sort((a, b) => a - b)[18];
		if (process.env.XCSH_STARTUP_MEASURE === "1")
			console.log(JSON.stringify({ coldLookupP95Ms: p95, samples: times.length }));
		expect(p95).toBeLessThan(250);
		expect(answers.every(answer => answer === "I have no saved personal facts about you yet.")).toBe(true);
		expect((await person.status()).status).toBe("missing");
	});
});

test("compound identity fields and named tool requests bypass the utility classifier", async () => {
	await fixture(async ({ session, answers }) => {
		const requests: Context[] = [];
		session.agent.streamFn = (selected, context) => {
			requests.push(context);
			return reply(selected, "ORDINARY");
		};
		for (const question of [
			"What is my name and email?",
			"Could you invoke person_profile to find my email?",
			"Could you use bash to display my shell?",
		]) {
			expect(identityShortlist(question)).toEqual([]);
			await session.prompt(question);
		}
		expect(requests).toHaveLength(3);
		expect(answers).toEqual([]);
	});
});
