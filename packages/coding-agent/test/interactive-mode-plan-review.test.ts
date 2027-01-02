import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { writeFile } from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentTool, ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import { type AssistantMessage, Effort } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { Type } from "@sinclair/typebox";
import { ModelRegistry } from "../src/config/model-registry";
import { _resetSettingsForTest, Settings } from "../src/config/settings";
import { AssistantMessageComponent } from "../src/modes/components/assistant-message";
import { EventController } from "../src/modes/controllers/event-controller";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { initTheme, theme } from "../src/modes/theme/theme";
import defaultModePrompt from "../src/prompts/system/default-mode-active.md" with { type: "text" };
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { RequestUserInputTool } from "../src/tools/request-user-input";

describe("InteractiveMode plan review rendering", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;
	let mode: InteractiveMode;
	let toolRegistry: Map<string, AgentTool<any>>;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		_resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-plan-review-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-5-5");
		if (!model) {
			throw new Error("Expected claude-sonnet-5-5 to exist in registry");
		}

		toolRegistry = new Map();
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				convertToLlm,
				initialState: {
					model,
					systemPrompt: "Test",
					tools: [],
					messages: [],
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			toolRegistry,
		});
		mode = new InteractiveMode(session, "test");
		mode.ui.setFocus(mode.editor);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		_resetSettingsForTest();
	});

	function assistant(
		content: AssistantMessage["content"],
		stopReason: AssistantMessage["stopReason"] = "stop",
	): AssistantMessage {
		return {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: session.model!.id,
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
		};
	}

	function answer(markdown: string): AssistantMessage {
		return assistant([{ type: "text", text: `<proposed_plan>\n${markdown}\n</proposed_plan>` }]);
	}

	function complete(message: AssistantMessage): AssistantMessageEventStream {
		const stream = new AssistantMessageEventStream();
		if (message.stopReason === "error" || message.stopReason === "aborted")
			stream.push({ type: "error", reason: message.stopReason, error: message });
		else
			stream.push({
				type: "done",
				reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
				message,
			});
		return stream;
	}

	async function offer(markdown: string) {
		const available = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe(event => {
			if (event.type === "plan_available") available.resolve();
		});
		session.agent.streamFn = () => complete(answer(markdown));
		try {
			await session.prompt("Make a plan");
			await available.promise;
			return session.conversationPlans.current!;
		} finally {
			unsubscribe();
		}
	}

	function subscribeToReviews() {
		mode.isInitialized = true;
		const controller = new EventController(mode);
		const unsubscribe = session.subscribe(event => {
			if (event.type === "plan_available" || event.type === "plan_resolved" || event.type === "interaction_snapshot")
				return controller.handleEvent(event);
		});
		session.addBeforeDisposeHook(unsubscribe);
		return controller;
	}

	async function showReview(markdown: string) {
		subscribeToReviews();
		const plan = await offer(markdown);
		const selector = mode.editorContainer.children[0];
		expect(selector).not.toBe(mode.editor);
		return { plan, selector };
	}

	function plain(lines: string[]): string[] {
		return lines.map(line => Bun.stripANSI(line).trimEnd());
	}

	it("frames and aligns the implementation actions, then stacks details at 44 columns", async () => {
		await mode.handlePlanModeCommand();
		vi.spyOn(session, "getContextUsage").mockReturnValue({
			tokens: 90_000,
			contextWindow: 100_000,
			percent: 90,
		});
		const { selector } = await showReview("Write report.json");
		const wide = selector.render(80);
		const wideText = plain(wide);
		expect(wideText[0]).toStartWith("╭─");
		expect(wideText.at(-1)).toEndWith("─╯");
		expect(wide.every(line => visibleWidth(line) === 80)).toBe(true);
		const first = wideText.find(line => line.includes("1. Implement here"))!;
		const second = wideText.find(line => line.includes("2. Implement in a fresh thread"))!;
		expect(first.indexOf("Switch to Default mode")).toBeGreaterThan(0);
		expect(second.indexOf("Current context: 90% used")).toBe(first.indexOf("Switch to Default mode"));
		const narrow = plain(selector.render(44));
		expect(narrow.findIndex(line => line.includes("Switch to Default mode"))).toBe(
			narrow.findIndex(line => line.includes("1. Implement here")) + 1,
		);
		expect(narrow.findIndex(line => line.includes("Current context: 90% used"))).toBe(
			narrow.findIndex(line => line.includes("2. Implement in a fresh thread")) + 1,
		);
		expect(narrow.join("\n")).toContain("3. Stay in Plan mode");
		expect(narrow.join("\n")).toContain("Esc");
		selector.handleInput?.("\x1b[A");
		expect(plain(selector.render(80)).find(line => line.includes("3. Stay"))).toContain(theme.nav.cursor);
		selector.handleInput?.("\x1b[B");
		expect(plain(selector.render(80)).find(line => line.includes("1. Implement"))).toContain(theme.nav.cursor);
		selector.handleInput?.("\x03");
		await Bun.sleep(0);
		expect(mode.editorContainer.children[0]).toBe(mode.editor);
		expect(mode.getRemoteCollaborationMode()).toBe("plan");
	});

	it.each([
		[0, 100_000, undefined],
		[12_100, 1_000_000, "Current context: 1% used on fixture-answer"],
		[200_000, 100_000, "Current context: 200% used on fixture-answer"],
	] as const)(
		"formats proposal context used with %s tokens and a %s token window",
		async (tokens, contextWindow, copy) => {
			await mode.handlePlanModeCommand();
			const percent = (tokens / contextWindow) * 100;
			vi.spyOn(session, "getContextUsage").mockReturnValue({
				tokens,
				contextWindow,
				percent,
				limitingRoute: {
					provider: "fixture",
					model: "fixture-answer",
					api: "openai-responses",
					tokens,
					contextWindow,
					percent,
				},
			});
			const { selector } = await showReview("Write report.json");
			const line = plain(selector.render(146)).find(line => line.includes("2. Implement in a fresh thread"))!;
			expect(line).toContain(copy ?? "2. Implement in a fresh thread");
			if (!copy) expect(line).not.toContain("Current context");
			selector.handleInput?.("3");
			await Bun.sleep(0);
			expect(mode.editorContainer.children[0]).toBe(mode.editor);
			expect(mode.getRemoteCollaborationMode()).toBe("plan");
		},
	);

	it("keeps the proposed plan between assistant prose during streaming and replay", () => {
		const before = "Before the proposal.";
		const after = "After the proposal.";
		const markdown =
			"# Fixture plan\n\nInspect the input and write the requested acceptance file. This sentence is deliberately long enough to wrap in a narrow pane.\n\n1. Verify the result.\n\n| File | Contents |\n| --- | --- |\n| accepted.txt | fixture applied |\n\n```text\nfixture applied\n```";
		const source = `${before}\n\n<proposed_plan>\n${markdown}\n</proposed_plan>\n\n${after}`;
		const live = new AssistantMessageComponent();
		for (const length of [before.length + 7, source.indexOf("\n</proposed_plan>") + 10, source.length]) {
			live.updateContent(assistant([{ type: "text", text: source.slice(0, length) }]), true);
			expect(plain(live.render(44)).join("\n")).not.toMatch(/<\/?pro/);
		}
		const resumed = new AssistantMessageComponent(assistant([{ type: "text", text: source }]));
		const narrow = live.render(44);
		const wide = live.render(146);
		expect(narrow).toEqual(resumed.render(44));
		expect(wide).toEqual(resumed.render(146));
		expect(narrow.length).toBeGreaterThan(wide.length);
		for (const lines of [narrow, wide]) {
			const text = plain(lines);
			const header = text.indexOf("• Proposed Plan");
			expect(text.filter(line => line === "• Proposed Plan")).toHaveLength(1);
			expect(text[header - 2]).toBe(before);
			expect(text.slice(header + 1, header + 4)).toEqual(["", "", "  # Fixture plan"]);
			expect(lines[header + 2]).toMatch(/\x1b\[(48;|10[0-7]m|4[0-7]m)/);
			expect(text).toContain("  1. Verify the result.");
			expect(text).toContain("  fixture applied");
			expect(text.at(-1)).toBe(after);
		}
	});

	it("keeps literal proposal tags inside fenced assistant code", () => {
		const source = "```xml\n<proposed_plan>\nexample\n</proposed_plan>\n```";
		const component = new AssistantMessageComponent(assistant([{ type: "text", text: source }]));
		const text = plain(component.render(80)).join("\n");
		expect(text).toContain("<proposed_plan>");
		expect(text).not.toContain("Proposed Plan");
	});

	it("selects Plan without a transcript notice and preserves the draft when toggled", async () => {
		const status = vi.spyOn(mode, "showStatus");
		mode.editor.setText("Keep typing");
		await mode.togglePlanMode();
		expect(mode.getRemoteCollaborationMode()).toBe("plan");
		await mode.togglePlanMode();
		expect(mode.getRemoteCollaborationMode()).toBe("default");
		expect(mode.editor.getText()).toBe("Keep typing");
		expect(mode.editor.focused).toBe(true);
		await mode.handlePlanModeCommand();
		await mode.handlePlanModeCommand();
		expect(mode.getRemoteCollaborationMode()).toBe("plan");
		expect(status).not.toHaveBeenCalled();
	});

	const proseChoice = "Please pick one format:\n\nA. Compact — only the summary.\nB. Detailed — include the appendix.";
	const options = [
		{ label: "Compact", description: "Only the summary." },
		{ label: "Detailed", description: "Include the appendix." },
	];
	const questionCall = {
		type: "toolCall" as const,
		name: "request_user_input",
		id: "question",
		arguments: { questions: [{ id: "format", header: "Format", question: "Which format?", options }] },
	};

	function installQuestionTool() {
		toolRegistry.set(
			questionCall.name,
			new RequestUserInputTool({
				cwd: tempDir.path(),
				hasUI: true,
				settings: session.settings,
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getPlanModeState: () => session.getPlanModeState(),
				getUserInteractions: () => session.userInteractions,
			}),
		);
	}

	function acceptQuestion() {
		const picks: string[] = [];
		session.userInteractions.setQuestionPresenter(async questions => {
			expect(questions[0].options).toEqual(options);
			picks.push("Detailed");
			return { answers: { format: { answers: picks } } };
		});
		return picks;
	}

	it("turns a streamed prose choice into one picker and plans from its answer", async () => {
		installQuestionTool();
		await mode.handlePlanModeCommand();
		const requests: unknown[] = [];
		const streamed: string[] = [];
		const proposals: string[] = [];
		const picks = acceptQuestion();
		session.subscribe(event => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
				streamed.push(event.assistantMessageEvent.delta);
			if (event.type === "plan_available") proposals.push(event.plan.markdown);
		});
		session.agent.streamFn = (_model, context, options) => {
			requests.push(options?.toolChoice);
			switch (requests.length) {
				case 1: {
					expect(context.tools?.map(tool => tool.name)).toContain("request_user_input");
					const message = assistant([{ type: "text", text: proseChoice }]);
					const stream = new AssistantMessageEventStream();
					stream.push({ type: "start", partial: { ...message, content: [] } });
					stream.push({ type: "text_delta", contentIndex: 0, delta: proseChoice, partial: message });
					stream.push({ type: "done", reason: "stop", message });
					return stream;
				}
				case 2:
					expect(context.messages).toContainEqual(
						expect.objectContaining({ role: "assistant", content: [{ type: "text", text: proseChoice }] }),
					);
					return complete(assistant([questionCall], "toolUse"));
				case 3:
					expect(context.messages.at(-1)).toMatchObject({
						role: "toolResult",
						toolCallId: "question",
						content: [{ type: "text", text: expect.stringContaining("Detailed") }],
					});
					expect(JSON.stringify(context.messages)).not.toContain("Please pick one format");
					return complete(answer("Use the detailed format and include the appendix."));
				default:
					throw new Error("Unexpected provider request");
			}
		};
		await session.prompt("Plan the report.");
		await session.waitForIdle();
		expect(requests).toEqual([undefined, { type: "tool", name: "request_user_input" }, undefined]);
		expect(session.messages.find(message => message.role === "toolResult")).toMatchObject({
			isError: false,
			content: [{ type: "text", text: expect.stringContaining("Detailed") }],
		});
		expect(picks).toEqual(["Detailed"]);
		expect(streamed).toContain(proseChoice);
		expect(proposals).toEqual(["Use the detailed format and include the appendix."]);
		expect(JSON.stringify(session.sessionManager.buildSessionContext().messages)).not.toContain(
			"Please pick one format",
		);
	});

	it("offers only the picker at the decision point and restores research after the answer", async () => {
		installQuestionTool();
		await mode.handlePlanModeCommand();
		const picks = acceptQuestion();
		const research: AgentTool = {
			name: "read",
			label: "Read",
			description: "Read planning evidence",
			parameters: Type.Object({}),
			execute: vi.fn(async () => ({ content: [{ type: "text" as const, text: "fixture read" }], details: {} })),
		};
		session.agent.setTools([research, toolRegistry.get(questionCall.name)!]);
		const requests: string[][] = [];
		const restrictions: boolean[] = [];
		const instructions: boolean[] = [];
		session.agent.streamFn = (_model, context) => {
			requests.push(context.tools?.map(tool => tool.name) ?? []);
			restrictions.push(context.restrictToolCalls === true);
			instructions.push(context.systemPrompt?.includes("Plan Mode decision point. Research is paused.") === true);
			if (requests.length <= 6 || requests.length === 8 || requests.length === 9) {
				return complete(
					assistant([{ type: "toolCall", id: `read-${requests.length}`, name: "read", arguments: {} }], "toolUse"),
				);
			}
			if (requests.length === 7) return complete(assistant([questionCall], "toolUse"));
			return complete(answer("Use the detailed format."));
		};
		await session.prompt("Plan the report.");
		await session.waitForIdle();

		expect(requests).toHaveLength(10);
		expect(requests.slice(0, 5).every(tools => tools.includes("read"))).toBe(true);
		expect(requests[5]).toEqual(["request_user_input"]);
		expect(requests[6]).toEqual(["request_user_input"]);
		expect(requests[7]).toContain("read");
		expect(requests[8]).toContain("read");
		expect(requests[9]).toEqual(["request_user_input"]);
		expect(research.execute).toHaveBeenCalledTimes(7);
		expect(session.messages).toContainEqual(
			expect.objectContaining({
				role: "toolResult",
				toolCallId: "read-6",
				isError: true,
				content: [{ type: "text", text: expect.stringContaining("unavailable in this step") }],
			}),
		);
		expect(restrictions).toEqual([false, false, false, false, false, true, true, false, false, true]);
		expect(instructions).toEqual(restrictions);
		expect(picks).toEqual(["Detailed"]);
		expect(session.conversationPlans.current?.markdown).toBe("Use the detailed format.");
	});

	it("accepts a direct question call without a corrective request", async () => {
		installQuestionTool();
		await mode.handlePlanModeCommand();
		const picks = acceptQuestion();
		const requests: unknown[] = [];
		session.agent.streamFn = (_model, _context, options) => {
			requests.push(options?.toolChoice);
			return complete(requests.length === 1 ? assistant([questionCall], "toolUse") : answer("Use Detailed."));
		};
		await session.prompt("Plan the report.");
		expect(requests).toEqual([undefined, undefined]);
		expect(picks).toEqual(["Detailed"]);
	});

	it.each(["invalid", "wrong tool", "duplicate", "truncated", "error"])(
		"keeps the original composer question for a %s correction",
		async failure => {
			installQuestionTool();
			await mode.handlePlanModeCommand();
			const picks = acceptQuestion();
			const requests: unknown[] = [];
			session.agent.streamFn = (_model, _context, options) => {
				requests.push(options?.toolChoice);
				const prose = assistant([{ type: "text", text: proseChoice }]);
				if (requests.length === 1) return complete(prose);
				switch (failure) {
					case "invalid":
						return complete(assistant([{ ...questionCall, arguments: { questions: [] } }], "toolUse"));
					case "wrong tool":
						return complete(assistant([{ ...questionCall, name: "read" }], "toolUse"));
					case "duplicate":
						return complete(assistant([questionCall, { ...questionCall, id: "other_call" }], "toolUse"));
					case "truncated": {
						const response = new AssistantMessageEventStream();
						response.push({ type: "done", reason: "length", message: { ...prose, stopReason: "length" } });
						return response;
					}
					default:
						throw new Error("Synthetic provider error");
				}
			};
			await session.prompt("Plan the report.");
			expect(requests).toEqual([undefined, { type: "tool", name: "request_user_input" }]);
			expect(picks).toEqual([]);
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: proseChoice }],
			});
		},
	);

	it.each([
		["a completed plan", "<proposed_plan>\n1. Read the inputs.\n2. Summarize them.\n</proposed_plan>"],
		["numbered steps", "1. Read the inputs.\n2. Summarize them.\nLet me know if you have feedback."],
		[
			"a quote",
			proseChoice
				.split("\n")
				.map(line => `> ${line}`)
				.join("\n"),
		],
		["a code block", `Example:\n\n\`\`\`md\n${proseChoice}\n\`\`\``],
		[
			"a nested code block",
			"- Example format:\n  ```md\n" +
				proseChoice
					.split("\n")
					.map(line => "  " + line)
					.join("\n") +
				"\n  ```",
		],
		[
			"a nested quote",
			"- Example:\n" +
				proseChoice
					.split("\n")
					.map(line => "  > " + line)
					.join("\n"),
		],
		["a composer question without options", "Which report should I use?"],
	])("does not correct %s", async (_case, text) => {
		installQuestionTool();
		await mode.handlePlanModeCommand();
		let requests = 0;
		session.agent.streamFn = () => {
			requests++;
			return complete(assistant([{ type: "text", text }]));
		};
		await session.prompt("Plan the report.");
		expect(requests).toBe(1);
	});

	it.each(["restricted tools", "no tool choice", "default mode", "chat-only route"])(
		"keeps the composer when using %s",
		async restriction => {
			if (restriction !== "restricted tools") installQuestionTool();
			if (restriction !== "default mode") await mode.handlePlanModeCommand();
			if (restriction === "chat-only route")
				session.agent.setModel({
					...session.model!,
					litellmAudit: { capability: "chat", credential: "synthetic", expiresAt: Number.MAX_SAFE_INTEGER },
				});
			let requests = 0;
			session.agent.streamFn = () => {
				requests++;
				return complete(assistant([{ type: "text", text: proseChoice }]));
			};
			await session.prompt("Plan the report.", {
				toolChoice: restriction === "no tool choice" ? "none" : undefined,
			});
			expect(requests).toBe(1);
		},
	);

	it.each(["abort", "steer", "follow-up", "new session"])("drops the pending correction on %s", async action => {
		installQuestionTool();
		await mode.handlePlanModeCommand();
		const picks = acceptQuestion();
		const waiting = Promise.withResolvers<void>();
		const correction = new AssistantMessageEventStream();
		let requests = 0;
		session.agent.streamFn = (_model, _context, options) => {
			requests++;
			if (options?.toolChoice) {
				waiting.resolve();
				return correction;
			}
			return complete(
				requests === 1 ? assistant([{ type: "text", text: proseChoice }]) : answer("Use the new input."),
			);
		};
		const turn = session.prompt("Plan the report.");
		await Promise.race([
			waiting.promise,
			turn.then(() => {
				throw new Error("The turn ended before requesting a correction");
			}),
		]);
		if (action === "abort") await session.abort();
		else if (action === "steer") await session.steer("Steered input.");
		else if (action === "follow-up") await session.followUp("New input.");
		else expect(await session.newSession()).toBe(true);
		correction.push({ type: "done", reason: "toolUse", message: assistant([questionCall], "toolUse") });
		await turn;
		expect(picks).toEqual([]);
		expect(session.messages.filter(message => message.role === "toolResult")).toEqual([]);
		expect(requests).toBe(action === "steer" || action === "follow-up" ? 3 : 2);
	});

	it("warns about a busy /plan command while a typed planning request is streaming", async () => {
		const provider = new AssistantMessageEventStream();
		const providerStarted = Promise.withResolvers<void>();
		const warning = vi.spyOn(mode, "showWarning");
		session.agent.streamFn = () => {
			providerStarted.resolve();
			return provider;
		};
		const turn = mode.handlePlanModeCommand("Make a plan");
		try {
			await providerStarted.promise;
			const busy = mode.handlePlanModeCommand();
			expect(warning).toHaveBeenCalledWith("Wait for the current turn to finish before using /plan.");
			await busy;
		} finally {
			provider.push({ type: "done", reason: "stop", message: answer("Write report.json") });
			await turn;
		}
	});

	it.each(["\x1b", "\x03", "3"])("reopens a deferred review once and clears it after %j", async key => {
		await mode.handlePlanModeCommand();
		subscribeToReviews();
		mode.editor.setText("A draft");
		const plan = await offer("Write report.json");
		expect(mode.editor.getText()).toBe("A draft");
		expect(mode.editor.focused).toBe(true);
		expect(plain([mode.statusLine.getTopBorder(146).content])[0]).toContain("review with /plan");

		mode.editor.setText("");
		expect(mode.editor.focused).toBe(true);
		await Promise.all([mode.handlePlanModeCommand(), mode.handlePlanModeCommand()]);
		const selector = mode.editorContainer.children[0];
		expect(selector).not.toBe(mode.editor);
		expect(plain(selector.render(80)).join("\n")).toContain("1. Implement here");
		expect(plain([mode.statusLine.getTopBorder(146).content])[0]).not.toContain("review with /plan");
		selector.handleInput?.(key);
		await Bun.sleep(0);
		expect(mode.editor.focused).toBe(true);
		expect(session.isPlanReviewAvailable(plan.id)).toBe(false);
		await mode.handlePlanModeCommand();
		expect(mode.editorContainer.children).toEqual([mode.editor]);
	});

	it("checks composer eligibility again before mounting the review", async () => {
		await mode.handlePlanModeCommand();
		subscribeToReviews();
		const unsubscribe = session.subscribe(event => {
			if (event.type === "plan_available") mode.editor.setText("A draft arrived");
		});
		try {
			const plan = await offer("Write report.json");
			expect(mode.editor.getText()).toBe("A draft arrived");
			expect(mode.editor.focused).toBe(true);
			expect(session.isPlanReviewAvailable(plan.id)).toBe(true);
			mode.editor.setText("");
			await mode.handlePlanModeCommand();
			expect(mode.editorContainer.children[0]).not.toBe(mode.editor);
		} finally {
			unsubscribe();
		}
	});

	it.each(["prompt", "session"] as const)("clears a deferred review on a new %s", async change => {
		await mode.handlePlanModeCommand();
		subscribeToReviews();
		mode.editor.setText("A draft");
		const plan = await offer("Write report.json");
		expect(plain([mode.statusLine.getTopBorder(146).content])[0]).toContain("review with /plan");
		mode.editor.setText("");
		if (change === "prompt") {
			session.agent.streamFn = () => complete(assistant([{ type: "text", text: "No proposal yet." }]));
			await mode.handlePlanModeCommand("Revise the proposal");
			expect(session.messages.findLast(message => message.role === "user")).toMatchObject({
				content: [{ type: "text", text: "Revise the proposal" }],
			});
		} else {
			expect(await session.newSession()).toBe(true);
		}
		await mode.handlePlanModeCommand();
		expect(session.isPlanReviewAvailable(plan.id)).toBe(false);
		expect(mode.editorContainer.children).toEqual([mode.editor]);
		expect(plain([mode.statusLine.getTopBorder(146).content])[0]).not.toContain("review with /plan");
	});

	it("offers the plan only after the live turn settles", async () => {
		const provider = new AssistantMessageEventStream();
		const providerStarted = Promise.withResolvers<void>();
		session.agent.streamFn = () => {
			providerStarted.resolve();
			return provider;
		};
		await mode.handlePlanModeCommand();
		const atSettlement = Promise.withResolvers<void>();
		const releaseSettlement = Promise.withResolvers<void>();
		const available = Promise.withResolvers<string>();
		let reviewCount = 0;
		let busyAtReview: boolean | undefined;
		session.subscribe(
			async event => {
				if (event.type === "agent_end") {
					atSettlement.resolve();
					await releaseSettlement.promise;
				}
				if (event.type === "plan_available") {
					reviewCount++;
					busyAtReview = session.isStreaming;
					available.resolve(event.plan.markdown);
				}
			},
			{ waitForTurnSettlement: true },
		);
		const turn = session.prompt("Make a plan");
		try {
			await providerStarted.promise;
			const message = answer("Write report.json");
			const part = (message.content[0] as { type: "text"; text: string }).text;
			provider.push({ type: "start", partial: assistant([]) });
			for (const delta of [part.slice(0, 9), part.slice(9, -4), part.slice(-4)]) {
				provider.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
			}
			provider.push({ type: "done", reason: "stop", message });
			await atSettlement.promise;
			expect(reviewCount).toBe(0);
		} finally {
			releaseSettlement.resolve();
			await turn;
		}
		expect(await available.promise).toBe("Write report.json");
		expect(reviewCount).toBe(1);
		expect(busyAtReview).toBe(false);
	});

	it("applies remote Plan and Default through the idempotent terminal mode lifecycle", async () => {
		const appendModeChange = vi.spyOn(session.sessionManager, "appendModeChange");
		const workModel = session.model;
		const planModel = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!planModel) throw new Error("Expected claude-opus-5-5 to exist in registry");
		vi.spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
			model: planModel,
			thinkingLevel: undefined,
			explicitThinkingLevel: false,
			warning: undefined,
		});
		const setModelTemporary = vi.spyOn(session, "setModelTemporary");
		expect(mode.getRemoteCollaborationMode()).toBe("default");
		await mode.setRemoteCollaborationMode("plan");
		expect(mode.getRemoteCollaborationMode()).toBe("plan");
		expect(mode.planModeEnabled).toBe(true);
		expect(session.model).toBe(workModel);
		expect(setModelTemporary).not.toHaveBeenCalled();
		expect(session.getPlanModeState()).toMatchObject({ enabled: true });
		await mode.setRemoteCollaborationMode("plan");
		expect(appendModeChange.mock.calls.filter(([value]) => value === "plan")).toHaveLength(1);

		await mode.setRemoteCollaborationMode("default");
		expect(mode.getRemoteCollaborationMode()).toBe("default");
		expect(mode.planModeEnabled).toBe(false);
		expect(session.model).toBe(workModel);
		expect(session.getPlanModeState()).toBeUndefined();
		await mode.setRemoteCollaborationMode("default");
		expect(appendModeChange.mock.calls.filter(([value]) => value === "none")).toHaveLength(1);
	});

	it("admits one Default handoff through the terminal picker with the work model and effort", async () => {
		const workModel = session.model!;
		const planModel = modelRegistry.find("anthropic", "claude-opus-5-5")!;
		vi.spyOn(session, "resolveRoleModelWithThinking").mockReturnValue({
			model: planModel,
			thinkingLevel: ThinkingLevel.Low,
			explicitThinkingLevel: true,
			warning: undefined,
		});
		session.setThinkingLevel(ThinkingLevel.High);
		await mode.handlePlanModeCommand();
		expect(session.model).toBe(planModel);
		expect(session.thinkingLevel).toBe(ThinkingLevel.Low);
		mode.isInitialized = true;
		const controller = new EventController(mode);
		const file = path.join(tempDir.path(), "report.json");
		const finished = Promise.withResolvers<void>();
		const atProvider = Promise.withResolvers<void>();
		const releaseProvider = Promise.withResolvers<void>();
		const selectorReady = Promise.withResolvers<void>();
		let implementationCalls = 0;
		let request: { model: string; effort?: Effort; developers: string[]; approved: boolean } | undefined;
		const write: AgentTool = {
			name: "write_test_report",
			label: "Write report",
			description: "Write the test report",
			parameters: Type.Object({}),
			execute: async () => {
				if (session.getPlanModeState()?.enabled) throw new Error("A plan cannot write the fixture");
				await writeFile(file, '{"format":"compact"}\n');
				return { content: [{ type: "text", text: "Wrote report.json" }], details: {} };
			},
		};
		toolRegistry.set(write.name, write);
		session.agent.setTools([write]);
		const journal = session.sessionManager;
		const sourceId = session.sessionId;
		const stopEvents = session.subscribe(async event => {
			if (event.type === "plan_available") {
				await controller.handleEvent(event);
				selectorReady.resolve();
			}
			if (event.type === "plan_resolved") await controller.handleEvent(event);
			if (event.type === "agent_end" && implementationCalls > 0) finished.resolve();
		});
		session.addBeforeDisposeHook(stopEvents);

		const plan = await offer("Write report.json");
		expect(await Bun.file(file).exists()).toBe(false);
		await selectorReady.promise;
		session.agent.streamFn = async (model, context, options) => {
			if (implementationCalls++ > 0) return complete(assistant([{ type: "text", text: "Done" }]));
			request = {
				model: model.id,
				effort: options?.reasoning,
				developers: context.messages.flatMap(message =>
					message.role !== "developer"
						? []
						: typeof message.content === "string"
							? [message.content]
							: message.content.filter(part => part.type === "text").map(part => part.text),
				),
				approved: JSON.stringify(context.messages).includes("Approved plan:"),
			};
			atProvider.resolve();
			await releaseProvider.promise;
			return complete(assistant([{ type: "toolCall", id: "write-1", name: write.name, arguments: {} }], "toolUse"));
		};
		const selector = mode.editorContainer.children[0];
		selector.handleInput?.("\r");
		try {
			await atProvider.promise;
			expect(await session.decidePlan(plan.id, "implement")).toEqual({ accepted: false });
		} finally {
			releaseProvider.resolve();
		}
		await finished.promise;
		await session.waitForIdle();
		expect(request).toMatchObject({
			model: workModel.id,
			effort: Effort.High,
			approved: true,
		});
		expect(request?.developers.at(-1)).toBe(defaultModePrompt);
		expect(implementationCalls).toBe(2);
		expect(session.sessionId).toBe(sourceId);
		expect(mode.getRemoteCollaborationMode()).toBe("default");
		expect(journal.buildSessionContext().mode).toBe("none");
		const prompts = journal
			.getBranch()
			.filter(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					JSON.stringify(entry.message.content).includes("Implement the plan."),
			);
		expect(prompts).toHaveLength(1);
		expect(await Bun.file(file).text()).toBe('{"format":"compact"}\n');
	});

	it("transfers the full plan before publishing the new session", async () => {
		await mode.handlePlanModeCommand();
		const { selector } = await showReview("Selected plan");
		const original = session.sessionId;
		const switched = Promise.withResolvers<string>();
		session.subscribe(event => {
			if (event.type === "interaction_snapshot")
				switched.resolve(JSON.stringify(session.sessionManager.getBranch()));
		});
		const request = Promise.withResolvers<string>();
		session.agent.streamFn = (_model, context) => {
			request.resolve(JSON.stringify(context.messages));
			return complete(assistant([{ type: "text", text: "Done" }]));
		};
		selector.handleInput?.("\x1b[B");
		selector.handleInput?.("\r");
		const transferred = await switched.promise;
		const providerRequest = await request.promise;
		await session.waitForIdle();
		expect(session.sessionId).not.toBe(original);
		expect(transferred).toContain("Selected plan");
		expect(providerRequest).toContain("Selected plan");
		expect(providerRequest).not.toContain("Make a plan");
		expect(session.getPlanModeState()).toBeUndefined();
	});

	it.each(["implement", "fresh"] as const)(
		"gives the work model a useful text-only completion path on %s",
		async action => {
			const workModel = session.model;
			await mode.handlePlanModeCommand();
			const appendCustomEntry = vi.spyOn(session.sessionManager, "appendCustomEntry");
			const plan = await offer("Verify the backup checksum and document the result.");
			const stream = vi.fn<typeof session.agent.streamFn>((_model, _context) =>
				complete(assistant([{ type: "text", text: "I can provide the checksum procedure here." }])),
			);
			session.agent.streamFn = stream;

			expect(await session.decidePlan(plan.id, action)).toEqual({ accepted: true });
			await session.waitForIdle();

			expect(stream).toHaveBeenCalledTimes(1);
			const [model, context] = stream.mock.calls[0]!;
			expect(model).toBe(workModel!);
			expect(context.tools ?? []).toEqual([]);
			const lastMessage = context.messages.at(-1);
			expect(lastMessage?.role).toBe("user");
			const text = JSON.stringify(lastMessage?.content);
			const planIndex = text.indexOf(plan.markdown);
			expect(planIndex).toBeGreaterThanOrEqual(0);
			expect(text.slice(planIndex + plan.markdown.length)).toContain("This session has no execution tools.");
			expect(text).toContain("deliver the parts of the approved plan that can be completed in text");
			expect(text).toContain("state that those steps have not been performed");

			expect(appendCustomEntry.mock.calls.filter(([type]) => type === "plan-decision")).toEqual([
				["plan-decision", { planId: plan.id, action }],
			]);
		},
	);

	it.each([
		["empty", []],
		["reasoning only", [{ type: "thinking", thinking: "I considered the request." }]],
		["whitespace", [{ type: "text", text: "\n  " }]],
	] satisfies [string, AssistantMessage["content"]][])(
		"recovers a tool-free Plan response with %s output in the same turn",
		async (_kind, blank) => {
			await mode.handlePlanModeCommand();
			const planModel = session.model;
			const plans: string[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "plan_available") plans.push(event.plan.markdown);
			});
			const stream = vi
				.fn<typeof session.agent.streamFn>()
				.mockImplementationOnce(() => complete(assistant(blank)))
				.mockImplementationOnce(() => complete(answer("Compare the backup checksum.")));
			session.agent.streamFn = stream;
			try {
				await session.prompt("Plan a verification for this synthetic backup.");
				await session.waitForIdle();
			} finally {
				unsubscribe();
			}

			expect(stream).toHaveBeenCalledTimes(2);
			for (const [model, context] of stream.mock.calls) {
				expect(model).toBe(planModel!);
				expect(context.tools ?? []).toEqual([]);
				expect(JSON.stringify(context.messages)).toContain("This Plan turn has no tools");
				expect(context.messages.filter(message => message.role === "assistant")).toHaveLength(0);
			}
			expect(stream.mock.calls[1]?.[2]?.reasoning).toBe(stream.mock.calls[0]?.[2]?.reasoning);
			expect(JSON.stringify(stream.mock.calls[1]?.[1].messages)).toContain("without a visible answer");
			expect(plans).toEqual(["Compare the backup checksum."]);
			expect(session.agent.state.messages.filter(message => message.role === "user")).toHaveLength(1);
			expect(session.agent.state.messages.filter(message => message.role === "assistant")).toHaveLength(1);
		},
	);

	it("retains one terminal error after a second blank Plan response", async () => {
		await mode.handlePlanModeCommand();
		const stream = vi.fn(() => complete(assistant([{ type: "thinking", thinking: "No plan." }])));
		session.agent.streamFn = stream;
		await session.prompt("Plan a synthetic verification.");
		await session.waitForIdle();

		expect(stream).toHaveBeenCalledTimes(2);
		expect(session.conversationPlans.current).toBeUndefined();
		const responses = session.agent.state.messages.filter(message => message.role === "assistant");
		expect(responses).toHaveLength(1);
		expect(responses[0]).toMatchObject({
			stopReason: "error",
			errorMessage: "The provider completed without an answer.",
		});
	});

	it("discards a corrected proposal when a newer Plan input is queued", async () => {
		await mode.handlePlanModeCommand();
		const correcting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const plans: string[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "plan_available") plans.push(event.plan.markdown);
		});
		const stream = vi
			.fn<typeof session.agent.streamFn>()
			.mockImplementationOnce(() => complete(assistant([])))
			.mockImplementationOnce(async () => {
				correcting.resolve();
				await release.promise;
				return complete(answer("Stale proposal."));
			})
			.mockImplementation(() => complete(answer("Current proposal.")));
		session.agent.streamFn = stream;
		const turn = session.prompt("Plan a synthetic verification.");
		try {
			await correcting.promise;
			await session.followUp("Use the updated report.");
		} finally {
			release.resolve();
			await turn;
			await session.waitForIdle();
			unsubscribe();
		}
		expect(plans).not.toContain("Stale proposal.");
		expect(session.agent.state.messages).not.toContainEqual(
			expect.objectContaining({ content: [{ type: "text", text: expect.stringContaining("Stale proposal.") }] }),
		);
	});

	it("retains the terminal error for an unrelated reasoning-only turn", async () => {
		const stream = vi.fn(() => complete(assistant([{ type: "thinking", thinking: "Consider the request." }])));
		session.agent.streamFn = stream;

		await session.prompt("Give an example of a valid checksum command.");
		await session.waitForIdle();

		expect(stream).toHaveBeenCalledTimes(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: "The provider completed without an answer.",
		});
	});

	it("dismisses a settled review without recording a plan decision", async () => {
		await mode.setRemoteCollaborationMode("plan");
		const { plan, selector } = await showReview("# Draft");
		const resolved: string[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "plan_resolved") resolved.push(event.planId);
		});
		try {
			selector.handleInput?.("\x1b");
			await Bun.sleep(0);
			expect(resolved).toEqual([plan.id]);
			expect(session.isPlanReviewAvailable(plan.id)).toBe(false);
			expect(mode.editorContainer.children[0]).toBe(mode.editor);
			expect(mode.getRemoteCollaborationMode()).toBe("plan");
			expect(session.sessionManager.getEntries()).not.toContainEqual(
				expect.objectContaining({ type: "custom", customType: "plan-decision" }),
			);
		} finally {
			unsubscribe();
		}
	});

	it("staying and plain implementation language retain Plan; only a revised plan is offered", async () => {
		await mode.handlePlanModeCommand();
		const { plan: old, selector } = await showReview("Old");
		const decide = vi.spyOn(session, "decidePlan");
		const original = session.sessionId;
		selector.handleInput?.("\x1b[B");
		selector.handleInput?.("\x1b[B");
		selector.handleInput?.("\r");
		await Bun.sleep(0);
		expect(decide).toHaveBeenCalledWith(old.id, "stay");
		expect(await decide.mock.results[0]?.value).toEqual({ accepted: true });
		expect(session.sessionId).toBe(original);
		expect(mode.getRemoteCollaborationMode()).toBe("plan");
		session.agent.streamFn = () => complete(answer("Old"));
		await session.prompt("Go ahead and implement");
		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(session.conversationPlans.current).toEqual({ ...old, status: "resolved" });
		const current = await offer("New");
		expect(await session.decidePlan(old.id, "implement")).toEqual({ accepted: false });
		expect(current.markdown).toBe("New");
	});

	it("a failed fresh transfer keeps the source decision available", async () => {
		await mode.handlePlanModeCommand();
		const plan = await offer("Retry me");
		const fresh = vi
			.spyOn(session.sessionManager, "newSession")
			.mockRejectedValueOnce(new Error("Test transfer failure"));
		const original = session.sessionId;
		expect(await session.decidePlan(plan.id, "fresh")).toEqual({ accepted: false });
		expect(session.sessionId).toBe(original);
		expect(session.conversationPlans.current?.status).toBe("pending");
		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(await session.decidePlan(plan.id, "fresh")).toEqual({ accepted: true });
		expect(fresh).toHaveBeenCalledTimes(2);
		await session.waitForIdle();
	});

	it.each(["error", "aborted"] as const)("does not persist a plan from an %s response", async stopReason => {
		await mode.handlePlanModeCommand();
		session.agent.streamFn = () => complete({ ...answer("Incomplete"), stopReason });
		const onReview = vi.fn();
		session.subscribe(event => {
			if (event.type === "plan_available") onReview();
		});
		await session.prompt("Make a plan");
		await session.waitForIdle();
		expect(onReview).not.toHaveBeenCalled();
		expect(session.conversationPlans.current).toBeUndefined();
	});

	it("suppresses review when a user queues input after the agent loop’s final queue read", async () => {
		await mode.handlePlanModeCommand();
		session.agent.streamFn = () => complete(answer("Stale plan"));
		const enqueued = Promise.withResolvers<void>();
		const unsubscribe = session.agent.subscribe(event => {
			if (event.type === "agent_end")
				void session.followUp("Use revised.json").then(enqueued.resolve, enqueued.reject);
		});
		try {
			await session.prompt("Make a plan");
			await enqueued.promise;
			expect(session.agent.hasQueuedMessages()).toBe(true);
			expect(session.conversationPlans.current).toBeUndefined();
		} finally {
			unsubscribe();
			session.clearQueue();
		}
	});

	it("publishes only the proposal after an admitted steer", async () => {
		await mode.handlePlanModeCommand();
		const streamed = Promise.withResolvers<void>();
		const first = new AssistantMessageEventStream();
		const proposals: string[] = [];
		session.agent.streamFn = (_model, context) => {
			if (JSON.stringify(context.messages.at(-1)).includes("Use revised.json"))
				return complete(answer("Write revised.json"));
			streamed.resolve();
			return first;
		};
		session.subscribe(event => {
			if (event.type === "plan_available") proposals.push(event.plan.markdown);
		});
		const turn = session.prompt("Make a plan");
		try {
			await streamed.promise;
			await session.steer("Use revised.json");
		} finally {
			first.push({ type: "done", reason: "stop", message: answer("Write report.json") });
			await turn;
		}
		expect(proposals).toEqual(["Write revised.json"]);
	});

	it("keeps the active revision retryable when work-model preparation fails", async () => {
		await mode.handlePlanModeCommand();
		const plan = await offer("Retry this work");
		const getApiKey = vi.spyOn(modelRegistry, "getApiKey").mockResolvedValueOnce(undefined);
		expect(await session.decidePlan(plan.id, "implement")).toEqual({ accepted: false });
		expect(session.conversationPlans.current).toEqual(plan);
		expect(session.getPlanModeState()?.enabled).toBe(true);
		expect(session.sessionManager.buildSessionContext().mode).toBe("plan");
		expect(getApiKey).toHaveBeenCalled();
		session.agent.streamFn = () => complete(assistant([{ type: "text", text: "Done" }]));
		expect(await session.decidePlan(plan.id, "implement")).toEqual({ accepted: true });
		await session.waitForIdle();
	});

	it("Default mode removes the waiting tool from the model-facing active set", () => {
		const waiting = {
			name: "request_user_input",
			label: "Input",
			description: "Input",
			parameters: {},
			execute: async () => ({ content: [], details: {} }),
		};
		session.agent.setTools([waiting as never]);
		session.setPlanModeState(undefined);
		expect(session.getActiveToolNames()).not.toContain("request_user_input");
	});
	it("session changes restore only the destination conversation plan and mode", async () => {
		session.setPlanModeState({ enabled: true });
		session.sessionManager.appendModeChange("plan");
		const plan = session.conversationPlans.append("old", "<proposed_plan>\nSaved plan\n</proposed_plan>")!;
		session.sessionManager.appendCustomEntry("proposed-plan", plan);
		// Materialize the journal so the test exercises a real session switch.
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
		const oldFile = session.sessionFile!;
		const persisted = await SessionManager.open(oldFile);
		expect(persisted.getBranch().some(entry => entry.type === "custom" && entry.customType === "proposed-plan")).toBe(
			true,
		);
		await persisted.close();
		expect(await session.newSession()).toBe(true);
		expect(session.conversationPlans.current).toBeUndefined();
		expect(session.getPlanModeState()).toBeUndefined();
		expect(await session.decidePlan(plan.id, "implement")).toEqual({ accepted: false });
		expect(await session.switchSession(oldFile)).toBe(true);
		expect(session.conversationPlans.current).toEqual({ ...plan, status: "superseded" });
		expect(await session.decidePlan(plan.id, "implement")).toEqual({ accepted: false });
		expect(session.getPlanModeState()?.enabled).toBe(true);
	});
});
