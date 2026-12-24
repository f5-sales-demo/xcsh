import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { prompt } from "@f5-sales-demo/pi-utils";
import { FRESH_PLAN_PREFIX, PLAN_ACTIONS } from "../../chat-ui/src/interactions/conversation-plan";
import { requestUserInputSchema } from "../src/tools/request-user-input";

const root = resolve(import.meta.dir, "../../chat-ui/test/fixtures/codex-interactions");
const manifest = JSON.parse(readFileSync(resolve(root, "manifest.json"), "utf8"));
test("question contracts retain the frozen acceptance revision and hashes", () => {
	expect(manifest.questionParity.commit).toBe("ac9b5b8380517ded445b09dd3196d8d9e2ba3c59");
	for (const [file, digest] of Object.entries(manifest.questionParity.files))
		expect(
			createHash("sha256")
				.update(readFileSync(resolve(root, file)))
				.digest("hex"),
		).toBe(String(digest));
	const normalize = (text: string) => prompt.format(text).replaceAll("...", "…").replace(/\s+/g, " ").trim();
	expect(
		normalize(readFileSync(resolve(import.meta.dir, "../src/prompts/system/default-mode-active.md"), "utf8")),
	).toBe(
		normalize(
			readFileSync(
				resolve(root, "question-parity/codex-rs/collaboration-mode-templates/templates/default.source"),
				"utf8",
			),
		),
	);
});
test("pinned reference fixture bytes retain independent upstream provenance", () => {
	expect(manifest.commit).toBe("d6d43270bd791c41624fd3ee25a37e80a38d374e");
	expect(manifest.upstreamComparisonCommit).toBe("ebc05da3bdb76f25861e7cb418bd06d28cadc609");
	expect(manifest.upstreamComparisonCommit).toBe("ebc05da3bdb76f25861e7cb418bd06d28cadc609");
	for (const [file, digest] of Object.entries(manifest.files))
		expect(
			createHash("sha256")
				.update(readFileSync(resolve(root, file)))
				.digest("hex"),
		).toBe(String(digest));
});
test("waiting field descriptions match pinned Codex source text", () => {
	const source = readFileSync(
		resolve(root, "codex-rs/core/src/tools/handlers/request_user_input_spec.source"),
		"utf8",
	).replaceAll('\\"', '"');
	function visit(value: unknown): void {
		if (value === null || typeof value !== "object") return;
		for (const [key, child] of Object.entries(value)) {
			if (key === "description" && typeof child === "string") expect(source).toContain(child);
			else visit(child);
		}
	}
	visit(requestUserInputSchema);
});
test("plan prompt applies the xcsh question policy to pinned source", () => {
	const upstream = readFileSync(resolve(root, "codex-rs/collaboration-mode-templates/templates/plan.source"), "utf8");
	const upstreamQuestionRules = [
		"* Strongly prefer using the `request_user_input` tool to ask any questions.",
		"* Offer only meaningful multiple‑choice options; don’t include filler choices that are obviously wrong or irrelevant.",
		"* In rare cases where an unavoidable, important question can’t be expressed with reasonable multiple‑choice options (due to extreme ambiguity), you may ask it directly without the tool.",
	].join("\n");
	const xcshQuestionRules = [
		"* When a material choice blocks the plan and `request_user_input` is available, call it before presenting a plan. Put the question and meaningful choices in the tool call and wait for the answer.",
		"* When the tool is unavailable, ask one concise question in the composer. If a material question cannot be expressed as a choice, ask it directly.",
	].join("\n");
	expect(upstream.split(upstreamQuestionRules)).toHaveLength(2);
	const actual = readFileSync(resolve(import.meta.dir, "../src/prompts/system/plan-mode-active.md"), "utf8");
	expect(actual).toBe(upstream.replace(upstreamQuestionRules, xcshQuestionRules));
	const implementation = readFileSync(resolve(root, "codex-rs/tui/src/chatwidget/plan_implementation.source"), "utf8");
	for (const action of PLAN_ACTIONS) expect(implementation).toContain(action.label);
	expect(implementation).toContain("AppEvent::FollowTranscript");
	const block = implementation.split("PLAN_IMPLEMENTATION_CLEAR_CONTEXT_PREFIX: &str = concat!(")[1].split(");")[0];
	expect([...block.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)].map(match => JSON.parse(`"${match[1]}"`)).join("")).toBe(
		FRESH_PLAN_PREFIX,
	);
});

test("app-server fixtures pin blocking, secret, and active-status contracts", () => {
	const item = readFileSync(resolve(root, "codex-rs/app-server-protocol/src/protocol/v2/item.source"), "utf8");
	const thread = readFileSync(resolve(root, "codex-rs/app-server-protocol/src/protocol/v2/thread.source"), "utf8");
	expect(item).toContain("pub is_secret: bool");
	expect(item).toContain("pub is_blocking: bool");
	expect(thread).toContain("active_flags: Vec<ThreadActiveFlag>");
	expect(thread).toContain("WaitingOnUserInput");
});

test("normal-work comparison independently pins the current Default policy and async handler", () => {
	expect(manifest.normalWorkComparison.commit).toBe("4b5c11134974dd6ec733b89d0e5a5f4c7d74856d");
	for (const [file, digest] of Object.entries(manifest.normalWorkComparison.files))
		expect(
			createHash("sha256")
				.update(readFileSync(resolve(root, file)))
				.digest("hex"),
		).toBe(String(digest));
	const source = readFileSync(
		resolve(root, "codex-rs/core/src/tools/handlers/request_user_input_async-normal-work.source"),
		"utf8",
	);
	expect(source).toContain("AgentMessageDelivery::Async");
	expect(source).toContain("accepted");
});

test("reconnection parity has a separate byte-exact immutable reference", () => {
	expect(manifest.reconnectionParity.commit).toBe("ec746e0366ab26dae37f3a24d46fc081238e4c05");
	expect(Object.keys(manifest.reconnectionParity.files)).toHaveLength(3);
	for (const [file, digest] of Object.entries(manifest.reconnectionParity.files))
		expect(
			createHash("sha256")
				.update(readFileSync(resolve(root, file)))
				.digest("hex"),
		).toBe(String(digest));
	const recovery = readFileSync(resolve(root, "reconnection-parity/codex-rs/core/src/responses_retry.source"), "utf8");
	expect(recovery).toContain("Reconnecting... waiting for network");
	expect(recovery).toContain("!turn_context.session_source.is_internal()");
	expect(recovery).toContain("!turn_context.provider.info().is_amazon_bedrock()");
});
