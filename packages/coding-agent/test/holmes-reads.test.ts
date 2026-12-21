import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import {
	matchesHolmesEvidence,
	planHolmesRead,
	projectHolmesReadEvidence,
	projectOrdinaryAnsibleGuide,
} from "../src/routing/holmes-reads";

describe("Holmes prepared reads", () => {
	test("plans one literal workspace text read and binds it to the resolved file", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "xcsh-holmes-read-"));
		try {
			await mkdir(join(cwd, "reports"));
			await writeFile(join(cwd, "reports", "status.txt"), "ORCHID\n");
			await symlink(join(cwd, "reports", "status.txt"), join(cwd, "link.txt"));
			await symlink(join(cwd, "reports"), join(cwd, "report-alias"));
			const read = await planHolmesRead("Show the contents of reports/status.txt.", cwd, undefined);
			expect(read?.name).toBe("read");
			if (read?.name !== "read") throw new Error("Expected workspace read");
			const result = { content: [], details: { meta: { source: { type: "path", value: read.absolutePath } } } };
			expect(matchesHolmesEvidence(read, result)).toBe(true);
			expect(
				matchesHolmesEvidence(read, {
					content: [],
					details: { meta: { source: { type: "path", value: join(cwd, "report-alias", "status.txt") } } },
				}),
			).toBe(true);
			expect(
				matchesHolmesEvidence(read, {
					content: [],
					details: { ...result.details, suffixResolution: { from: "other", to: "status.txt" } },
				}),
			).toBe(false);
			expect(matchesHolmesEvidence(read, { content: [], details: { resolvedPath: "/tmp/other.txt" } })).toBe(false);
			for (const question of [
				"Read reports/status.txt and delete it.",
				"Read ../reports/status.txt.",
				"Read link.txt.",
				"Read .private/status.txt.",
				"Read https://example.test/status.txt.",
				"Read missing.txt.",
			]) {
				expect(await planHolmesRead(question, cwd, undefined)).toBeUndefined();
			}
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	test("requires XC authority and verifies response identity before recording evidence", async () => {
		const question = "Show origin pool orchid in namespace demo.";
		expect(await planHolmesRead(question, "/tmp", undefined)).toBeUndefined();
		const read = await planHolmesRead(question, "/tmp", {
			authority: "environment",
			environment: { XCSH_API_URL: "https://example.test" },
			sensitiveKeys: [],
		});
		expect(read?.name).toBe("xcsh_api");
		if (read?.name !== "xcsh_api") throw new Error("Expected XC read");
		const result = {
			details: {
				url: `https://example.test${read.arguments.path}`,
				scope: read.expected.scope,
				requestId: "fixture-id",
				status: 200,
				method: "GET",
				resolvedPath: read.arguments.path,
			},
			content: [{ type: "text", text: 'HTTP 200\n\n{"metadata":{"name":"orchid","namespace":"demo"}}' }],
		};
		expect(matchesHolmesEvidence(read, result)).toBe(true);
		expect(
			matchesHolmesEvidence(read, { ...result, details: { ...result.details, url: "https://other.test" } }),
		).toBe(false);
		expect(matchesHolmesEvidence(read, { ...result, content: [] })).toBe(false);
	});

	test("verifies both official Ansible links before using guide evidence", async () => {
		const read = await planHolmesRead("Show the F5 Distributed Cloud Ansible guide.", "/tmp", undefined);
		if (read?.name !== "ansible_guide") throw new Error("Expected Ansible guide");
		const guide = "https://f5-sales-demo.github.io/ansible/en/quickstart/";
		const repository = "https://github.com/f5-sales-demo/ansible";
		const result = {
			content: [{ type: "text", text: "Fixture extension body" }],
			details: { data: { guide, repository } },
		};
		expect(projectHolmesReadEvidence(read, result)).toEqual([
			{
				type: "text",
				text: JSON.stringify({ "English quickstart": guide, "Examples and generator repository": repository }),
			},
		]);
		expect(matchesHolmesEvidence(read, result)).toBe(true);
		expect(matchesHolmesEvidence(read, { ...result, details: { data: { guide } } })).toBe(false);
		expect(
			matchesHolmesEvidence(read, { ...result, details: { data: { guide, repository: "https://other.test" } } }),
		).toBe(false);
	});

	test("projects verified ordinary Ansible links with labels only during the current turn", async () => {
		const guide = "https://f5-sales-demo.github.io/ansible/en/quickstart/";
		const repository = "https://github.com/f5-sales-demo/ansible";
		const question: AgentMessage = { role: "user", content: "Find the links.", timestamp: 1 };
		const result = {
			role: "toolResult",
			toolCallId: "ordinary-guide",
			toolName: "ansible_guide",
			details: { data: { guide, repository } },
			content: [{ type: "text", text: JSON.stringify({ guide, repository }) }],
			isError: false,
			timestamp: 2,
		} satisfies AgentMessage;
		const messages: AgentMessage[] = [question, result];
		expect(await projectOrdinaryAnsibleGuide(messages, async () => false)).toBe(messages);
		const projected = await projectOrdinaryAnsibleGuide(messages, async () => true);
		expect(projected[1]).toMatchObject({
			toolCallId: result.toolCallId,
			content: [{ type: "text", text: expect.stringContaining("Examples and generator repository") }],
		});
		expect(projected[1]).not.toBe(result);
		const prepared = [question, { ...result, toolCallId: "call_holmes_prepared" }];
		expect(await projectOrdinaryAnsibleGuide(prepared, async () => true)).toBe(prepared);
		const failed = [question, { ...result, isError: true }];
		expect(await projectOrdinaryAnsibleGuide(failed, async () => true)).toBe(failed);
		const historical = [...messages, { ...question, timestamp: 3 }];
		expect(await projectOrdinaryAnsibleGuide(historical, async () => true)).toBe(historical);
		const incorrect = [question, { ...result, details: { data: { guide, repository: "https://other.test" } } }];
		expect(await projectOrdinaryAnsibleGuide(incorrect, async () => true)).toBe(incorrect);
	});

	test("keeps Ansible guide lookups distinct from playbook actions", async () => {
		expect(await planHolmesRead("Show the F5 Distributed Cloud Ansible guide.", "/tmp", undefined)).toEqual({
			name: "ansible_guide",
			arguments: {},
		});
		expect(await planHolmesRead("Run an Ansible playbook.", "/tmp", undefined)).toBeUndefined();
	});
});
