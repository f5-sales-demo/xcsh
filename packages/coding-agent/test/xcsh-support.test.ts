import { beforeAll, describe, expect, it } from "bun:test";
import type { TUI } from "@f5-sales-demo/pi-tui";
import { Settings } from "../src/config/settings";
import { ReportDetailsComponent } from "../src/modes/components/selector-frame";
import { SupportDetailComponent, SupportListComponent } from "../src/modes/components/support-panel";
import { initTheme, theme } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { resolveSupportList } from "../src/routing/support-list-intent";
import { resolveSupportSummary } from "../src/routing/support-summary-intent";
import { captureContextExecution, setContextExecutionDelegatedTenant } from "../src/services/context-execution";
import { type FetchFn, XCSHApiClient } from "../src/services/xcsh-api-client";
import { readSupportThread, type SupportReplyText, SupportService } from "../src/services/xcsh-support";
import { supportThreadLines } from "../src/services/xcsh-support-presentation";
import { handleSupport, openSupportTranscriptTicket, parseSupportArgs } from "../src/slash-commands/support";
import type { ToolSession } from "../src/tools";
import { kPrepareLatestSupportReply, XcshSupportTool } from "../src/tools/xcsh-support";

const base = "https://example-tenant.console.ves.volterra.io";
const token = "synthetic-sensitive-context-value";
const collection = "/api/web/namespaces/system/customer_supports";
const adminCollection = "/api/web/namespaces/system/admin/customer_supports";
const managedCollection = "/api/web/namespaces/system/managed_client/customer_supports";
const commentsRoute = "/api/web/namespaces/system/customer_support/example-object/comments";
const cursor = "2026-01-01T00:00:00.123456Z";
const caseSpec = { tp_id: "12345", subject: "Synthetic case", status: "STATUS_OPEN" };
const row = { name: "example-object", namespace: "system", get_spec: caseSpec };
const draft = {
	workspace: "Automation",
	type: "Technical Support",
	topic: "Product Question",
	priority: "PRIORITY_NORMAL",
	subject: "Synthetic draft",
	productData: `Example request\nAuthorization: APIToken ${token}`,
};

function fixture(handler: (url: URL) => Response | Promise<Response>) {
	const settings = Settings.isolated({
		"bash.environment": {
			XCSH_API_URL: base,
			XCSH_API_TOKEN: token,
			XCSH_NAMESPACE: "default",
			XCSH_LOGIN_PROFILE: "synthetic",
		},
		"xcsh.loginAuthority": "profile",
	});
	const calls: URL[] = [];
	const fetch: FetchFn = async (input, init) => {
		const url = new URL(String(input));
		expect(init?.method).toBe("GET");
		expect(init?.body).toBeUndefined();
		expect(init?.redirect).toBe("error");
		expect(new Headers(init?.headers).get("Authorization")).toBe(`APIToken ${token}`);
		calls.push(url);
		return handler(url);
	};
	const tool = new XcshSupportTool({ settings } as ToolSession, fetch);
	return { settings, calls, fetch, tool };
}

function slashContext(settings: Settings, answers: (string | readonly string[] | undefined)[]) {
	const screens: string[] = [];
	const errors: string[] = [];
	const ui = { terminal: { rows: 60 }, requestRender() {} } as TUI;
	const next = async (_label: string) => {
		const answer = answers.shift();
		return typeof answer === "string" ? answer : undefined;
	};
	const context = {
		settings,
		sessionManager: { getSessionId: () => "synthetic-session" },
		showError: (error: string) => errors.push(error),
		showHookInput: next,
		showHookEditor: next,
		async showHookSelector(label: string, choices: string[]) {
			screens.push([label, ...choices].join("\n"));
			const answer = await next(label);
			if (answer !== undefined) expect(choices).toContain(answer);
			return answer;
		},
		async showHookCustom<T>(factory: Parameters<InteractiveModeContext["showHookCustom"]>[0]) {
			const done = Promise.withResolvers<T>();
			const component = await factory(ui, theme, {} as never, value => done.resolve(value as T));
			try {
				if (component instanceof ReportDetailsComponent) {
					screens.push(component.render(110).join("\n"));
					component.handleInput("\x1b");
				} else if (component instanceof SupportListComponent) {
					const loading = component.render(110).join("\n");
					screens.push(loading);
					for (let attempt = 0; attempt < 100; attempt++) {
						const screen = component.render(110).join("\n");
						if (!screen.includes("Loading support requests")) {
							screens.push(screen);
							break;
						}
						await Bun.sleep(2);
					}
					const keys = answers.shift();
					if (typeof keys === "string" || keys === undefined) component.handleInput(keys ?? "\x1b");
					else for (const key of keys) component.handleInput(key);
				} else if (component instanceof SupportDetailComponent) {
					screens.push(component.render(110).join("\n"));
					component.handleInput("\t");
					for (let attempt = 0; attempt < 100; attempt++) {
						const screen = component.render(110).join("\n");
						if (screen.includes("Fixture comment")) {
							screens.push(screen);
							break;
						}
						await Bun.sleep(2);
					}
					component.handleInput("\x1b");
				}
				return await done.promise;
			} finally {
				if ("dispose" in component) component.dispose?.();
			}
		},
	};
	return { context: context as unknown as InteractiveModeContext, screens, errors };
}

describe("Support list routing", () => {
	it("accepts a Support list clause starting with also", async () => {
		const result = await resolveSupportList("Also list our open XC support cases.", async () => {
			throw new Error("Unexpected classifier request");
		});
		expect(result).toEqual({ source: "local", intent: { action: "list", scope: "admin", filter: "active" } });
	});

	it("routes direct ticket requests and keeps topic words out of status and scope", async () => {
		const combinations = ["Show me", "List", "Display", "Pull up", "Are there", "Do I have"].flatMap(verb =>
			["any", "my", "our", "the"].flatMap(owner =>
				(
					[
						["", "all"],
						["open", "active"],
						["pending", "active"],
						["closed", "closed"],
						["resolved", "closed"],
					] as const
				).flatMap(([word, filter]) =>
					["tickets", "support tickets"].map(
						noun =>
							({
								request: [verb, owner, word, noun].filter(Boolean).join(" ") + "?",
								filter,
								scope: owner === "my" || verb === "Do I have" ? "standard" : "admin",
							}) as const,
					),
				),
			),
		);
		for (const { request, filter, scope } of combinations) {
			expect(
				await resolveSupportList(request, async () => {
					throw Error("Unexpected classifier call");
				}),
			).toEqual({
				source: "local",
				intent: { action: "list", scope, filter },
			});
		}
		expect(
			await resolveSupportList("Show me any tickets related to client side defense", async () => undefined),
		).toEqual({
			source: "local",
			intent: { action: "list", scope: "admin", filter: "all", search: "client side defense" },
		});
		expect(
			await resolveSupportList("Show me closed tickets about open redirects", async () => undefined),
		).toMatchObject({
			intent: { filter: "closed", search: "open redirects" },
		});
	});

	it("uses grounded model evidence for flexible wording", async () => {
		const question = "Which tickets about Client Side Defense are still unresolved?";
		const answer = {
			decision: "list",
			evidence: "tickets",
			topic: "Client Side Defense",
			status: "still unresolved",
		};
		expect(
			await resolveSupportList(question, async input => {
				expect(input).toBe(question);
				return JSON.stringify(answer);
			}),
		).toEqual({
			source: "classifier",
			intent: { action: "list", scope: "admin", filter: "active", search: "Client Side Defense" },
		});
		for (const bad of [
			{ ...answer, topic: "Application Firewall" },
			{ ...answer, status: "closed" },
			{ ...answer, scope: "admin" },
		]) {
			expect((await resolveSupportList(question, async () => JSON.stringify(bad))).intent).toBeUndefined();
		}
		expect(
			(
				await resolveSupportList(
					"Which tickets mention admin login?",
					async () => '{"decision":"list","evidence":"tickets","topic":"admin login"}',
				)
			).intent?.scope,
		).toBe("admin");
		for (const request of [
			"Show my tickets and close one",
			"I created a ticket. Can you reopen it?",
			"I created a ticket",
			"Show my closed tickets and any open tickets",
			"Show all tickets except my tickets",
			"Close all my tickets",
			"Could you create support tickets for these issues?",
			"Show me Jira tickets",
			"Find tickets in another tenant",
			"Explain how to list support tickets",
		]) {
			expect(
				(
					await resolveSupportList(request, async () => {
						throw Error("Unexpected classifier call");
					})
				).intent,
			).toBeUndefined();
		}
	});

	it.each([
		["Show me closed tickets matching 00007656.", "admin", "closed", "00007656"],
		["Show me all my closed support cases about quota.", "standard", "closed", "quota"],
		["Show me my closed tickets across this tenant about quota.", "standard", "closed", "quota"],
		["List open tickets that I filed about client-side defense.", "standard", "active", "client-side defense"],
		["List closed cases submitted by me about open redirects.", "standard", "closed", "open redirects"],
		["Show me tickets about my dashboard.", "admin", "all", "my dashboard"],
		["List our pending support tickets about quotas.", "admin", "active", "quotas"],
	] as const)("handles %s as a single prepared list", async (question, scope, filter, search) => {
		expect(
			await resolveSupportList(question, async () => {
				throw Error("Unexpected classifier call");
			}),
		).toEqual({ source: "local", intent: { action: "list", scope, filter, search } });
	});

	it.each([
		[
			"I created a ticket about quota, can you check if it has been closed?",
			"ticket",
			"I created",
			"closed",
			"quota",
			"standard",
			"closed",
		],
		[
			"I created a ticket about quota. Is it still open?",
			"ticket",
			"I created",
			"still open",
			"quota",
			"standard",
			"active",
		],
		[
			"I filed a ticket about quota. Can you find the ticket?",
			"ticket",
			"I filed",
			undefined,
			"quota",
			"standard",
			"all",
		],
		[
			"Which tickets about open redirects were filed by me and are already closed?",
			"tickets",
			"filed by me",
			"closed",
			"open redirects",
			"standard",
			"closed",
		],
		[
			"Which support cases I’ve raised about DNS are not yet closed?",
			"support cases",
			"I’ve raised",
			"not yet closed",
			"DNS",
			"standard",
			"active",
		],
		["How many tickets have I opened?", "tickets", "have I opened", undefined, undefined, "standard", "all"],
		[
			"I submitted a case about quotas. Which closed tickets do we have?",
			"tickets",
			undefined,
			"closed",
			undefined,
			"admin",
			"closed",
		],
		["Which tickets mention my dashboard?", "tickets", undefined, undefined, "my dashboard", "admin", "all"],
		[
			"I’d like to see my open and closed tickets about quota.",
			"tickets",
			"my open and closed tickets",
			"open and closed",
			"quota",
			"standard",
			"all",
		],
		[
			"Which tickets mention my tickets as a feature?",
			"tickets",
			undefined,
			undefined,
			"my tickets as a feature",
			"admin",
			"all",
		],
		[
			"I submitted a ticket about quotas, but show me all closed tickets.",
			"tickets",
			undefined,
			"closed",
			undefined,
			"admin",
			"closed",
		],
	] as const)(
		"grounds audience, state, and search for %s",
		async (question, evidence, ownership, status, topic, scope, filter) => {
			const answer = { decision: "list", evidence, ownership, status, topic };
			expect(await resolveSupportList(question, async () => JSON.stringify(answer))).toEqual({
				source: "classifier",
				intent: { action: "list", scope, filter, ...(topic ? { search: topic } : {}) },
			});
			if (ownership) {
				expect(
					(await resolveSupportList(question, async () => JSON.stringify({ ...answer, ownership: "invented" })))
						.intent,
				).toBeUndefined();
			}
		},
	);

	it("grounds classifier decisions and derives filter and scope locally", async () => {
		const question = "Bring up my closed support tickets in standard scope.";
		const classify = async () => '{"decision":"list","evidence":"support tickets"}';
		expect(await resolveSupportList(question, classify)).toEqual({
			source: "classifier",
			intent: { action: "list", scope: "standard", filter: "closed" },
		});
		for (const output of [
			'{"decision":"list","evidence":"support cases"}',
			'{"decision":"list","evidence":"support tickets","scope":"admin"}',
			'{"decision":"detail"}',
			undefined,
		])
			expect((await resolveSupportList(question, async () => output)).intent).toBeUndefined();
	});

	it.each([
		"Show me the most recent support cases.",
		"Show me the most recent closed support cases.",
		"Pull up my closed support cases.",
		"Pull up my closed support cases and reopen the first one.",
		"Display open support requests in admin scope.",
		"Show me support cases and close the first one.",
		"List support cases for tenant example.",
		'"Show me support cases."',
		"Show the latest reply on the support case.",
		"Draft a support request.",
	])("never invokes the classifier for %s", async question => {
		const expected = question.startsWith("Display")
			? { scope: "admin", filter: "active" }
			: question.includes("most recent") || question === "Pull up my closed support cases."
				? {
						scope: question.includes("my") ? "standard" : "admin",
						filter: question.includes("closed") ? "closed" : "all",
					}
				: undefined;
		const result = await resolveSupportList(question, async () => {
			throw new Error("Unexpected classifier request");
		});
		if (expected) expect(result).toMatchObject({ source: "local", intent: expected });
		else expect(result).toEqual({ source: "none" });
	});
});

it("grounds the ticket and focus for compound Support synopsis requests", async () => {
	expect(
		await resolveSupportSummary("What are the next steps?", { caseId: "00007655" }, async () => {
			throw Error("Unexpected classifier call");
		}),
	).toEqual({ action: "summarize", caseId: "00007655", focus: "What are the next steps?" });
	const question = "Look up ticket 00007655 and tell me what was fixed and what I should do next.";
	expect(
		await resolveSupportSummary(question, { caseId: "01234567" }, async (input, hasReference) => {
			expect(input).toBe(question);
			expect(hasReference).toBe(true);
			return '{"decision":"summarize","focus":"what was fixed and what I should do next"}';
		}),
	).toEqual({ action: "summarize", caseId: "00007655", focus: "what was fixed and what I should do next" });
	expect(
		await resolveSupportSummary(question, undefined, async () => '{"decision":"summarize","caseId":"01234567"}'),
	).toBeUndefined();
	expect(
		await resolveSupportSummary(question, undefined, async () => '{"decision":"summarize","focus":"missing phrase"}'),
	).toBeUndefined();
	for (const prompt of [
		"Summarize ticket 00007655 and reopen it.",
		"Summarize ticket 00007655 and ticket 01234567.",
		"Summarize Jira ticket 00007655.",
		"Summarize support ticket 00007655 in another tenant.",
		"00007655",
	]) {
		expect(
			await resolveSupportSummary(prompt, undefined, async () => {
				throw Error("Unexpected classifier call");
			}),
		).toBeUndefined();
	}
});

describe("Support tool", () => {
	it("keeps original reply text in local views without serializing it into tool evidence", async () => {
		const address = "reporter@example.invalid";
		const body = `You can close the case.\n—\nExample Reporter <${address}>`;
		const { settings, fetch } = fixture(() =>
			Response.json({
				all_comments_returned: true,
				comments: [{ comment_id: "example-comment", plain_text: `\x1b[31m${body}\x1b[0m` }],
			}),
		);
		settings.set("bash.environment", { ...settings.get("bash.environment"), FIXTURE_ADDRESS: address });
		settings.set("xcsh.sensitiveKeys", ["FIXTURE_ADDRESS"]);
		const service = new SupportService(settings, captureContextExecution(settings), fetch);
		const replyText: SupportReplyText = new WeakMap();
		const thread = await readSupportThread(
			service,
			{ objectName: "example-object" },
			new AbortController().signal,
			undefined,
			replyText,
		);
		expect(thread.comments[0]?.text).toContain("[Redacted]");
		expect(JSON.stringify(thread)).not.toContain(address);
		expect(supportThreadLines(thread, undefined, replyText).join("\n")).toContain(body);
		expect(replyText.get(thread.comments[0]!)).toBe(body);
	});

	it("preserves CRLF and carriage-return line endings in local replies", async () => {
		const { settings, fetch } = fixture(() =>
			Response.json({
				all_comments_returned: true,
				comments: [
					{ comment_id: "example-comment", plain_text: "First paragraph.\r\n\r\nSecond paragraph.\rFinal line." },
				],
			}),
		);
		const service = new SupportService(settings, captureContextExecution(settings), fetch);
		const replyText: SupportReplyText = new WeakMap();
		const page = await service.execute({ action: "comments", objectName: "example-object" }, undefined, replyText);
		expect(replyText.get(page.comments[0]!)).toBe("First paragraph.\n\nSecond paragraph.\nFinal line.");
	});

	it("lists the selected scope and preserves partial rows and both identifiers", async () => {
		const { tool, calls } = fixture(url => {
			expect(url.searchParams.toString()).toBe("report_fields=spec");
			return url.pathname === collection
				? Response.json({ items: [row], errors: [{ code: 403, message: "private error body" }] })
				: new Response("private error body", { status: 403 });
		});
		const result = await tool.execute("list", { action: "list" });
		expect(result.details).toMatchObject({
			scope: "standard",
			partial: true,
			cases: [{ caseId: "12345", objectName: "example-object" }],
		});
		expect(result.isWarning).toBeTrue();
		expect(JSON.stringify(result)).not.toContain("private error body");
		await expect(tool.execute("admin", { action: "list", scope: "admin" })).rejects.toThrow(
			"tenant-wide support tickets was denied",
		);
		expect(calls.map(url => url.pathname)).toEqual([collection, adminCollection]);
	});

	it("searches ticket subjects and request text with a status filter without exposing descriptions", async () => {
		const { tool, calls } = fixture(() =>
			Response.json({
				items: [
					{ ...row, get_spec: { ...caseSpec, subject: "Client-Side Defense" } },
					{
						...row,
						name: "case-b",
						get_spec: {
							...caseSpec,
							tp_id: "12346",
							description: "Private description about Client-Side Defense telemetry",
						},
					},
					{
						...row,
						name: "case-c",
						get_spec: { ...caseSpec, tp_id: "12347", subject: "Client-Side Defense", status: "STATUS_CLOSED" },
					},
					{ ...row, name: "case-d", get_spec: { ...caseSpec, tp_id: "12348", subject: "Dashboard quota" } },
				],
			}),
		);
		const result = await tool.execute("list", { action: "list", filter: "active", search: "client side defense" });
		expect(result.details).toMatchObject({
			scope: "standard",
			search: "client side defense",
			partial: false,
			cases: [{ caseId: "12345" }, { caseId: "12346" }],
		});
		expect(JSON.stringify(result)).not.toContain("Private description");
		expect(calls.map(url => url.pathname)).toEqual([collection]);
	});

	it("states the empty ticket result inline and qualifies partial coverage", async () => {
		const { tool } = fixture(() =>
			Response.json({ items: [{ ...row, get_spec: { ...caseSpec, status: "STATUS_CLOSED" } }] }),
		);
		const result = await tool.execute("list", { action: "list", filter: "active" });
		expect(result.content).toEqual([{ type: "text", text: "No open tickets · My Tickets" }]);
		const partial = fixture(() => Response.json({ items: [], has_more: true }));
		const incomplete = await partial.tool.execute("list", { action: "list", filter: "active" });
		expect(incomplete.content[0]).toMatchObject({
			text: expect.stringContaining("No open tickets in the loaded results"),
		});
		expect(incomplete.isWarning).toBeTrue();
	});

	it("reads detail by provider ID and comments by XC name with UTC cutoff", async () => {
		const { tool, calls } = fixture(url =>
			url.pathname === `${collection}/12345`
				? Response.json({
						metadata: { name: row.name },
						spec: { ...caseSpec, description: "Synthetic description" },
					})
				: Response.json({
						all_comments_returned: url.searchParams.get("created_until_timestamp") !== cursor,
						comments: [
							{
								comment_id: "comment-1",
								created_at: "2025-12-31T23:00:00Z",
								plain_text: "Synthetic comment",
								html: "<script>synthetic</script>",
								author_email: "fixture@example.invalid",
								attachment_ids: ["fixture-id"],
							},
						],
					}),
		);
		const detail = await tool.execute("get", { action: "get", caseId: "12345" });
		expect(detail.details).toMatchObject({ case: { caseId: "12345", objectName: row.name } });
		const comments = await tool.execute("comments", {
			action: "comments",
			objectName: row.name,
			createdUntilTimestamp: cursor,
		});
		expect(comments.details).toMatchObject({
			action: "comments",
			until: cursor,
			partial: true,
			oldest: "2025-12-31T23:00:00Z",
			comments: [{ text: "Synthetic comment", attachments: 1 }],
		});
		expect(JSON.stringify(comments)).not.toMatch(/<script>|fixture@example|fixture-id/);
		await tool.execute("comments", { action: "comments", objectName: row.name });
		expect(calls.map(url => url.pathname)).toEqual([
			`${collection}/12345`,
			commentsRoute,
			commentsRoute,
			commentsRoute,
		]);
		expect(calls[2]?.searchParams.get("created_until_timestamp")).toBe(cursor);
		expect(calls[3]?.searchParams.get("created_until_timestamp")).toMatch(/^\d{4}-.+Z$/);
		for (const invalid of ["2026-02-30T12:00:00Z", "2026-01-01T12:00:00-05:00", "2026-01-01"]) {
			await expect(
				tool.execute("invalid", { action: "comments", objectName: row.name, createdUntilTimestamp: invalid }),
			).rejects.toThrow("UTC RFC 3339");
		}
		await expect(tool.execute("invalid", { action: "get", caseId: "../example" })).rejects.toThrow(
			"provider case ID",
		);
		expect(calls).toHaveLength(4);
	});

	it("validates draft choices, redacts preview text, and performs only namespace GETs", async () => {
		const { tool, calls } = fixture(() =>
			Response.json({
				items: [{ name: "shared" }, { name: "system" }, { name: "default" }, { name: "example-app" }],
			}),
		);
		for (const workspace of ["Automation", "Other"]) {
			const result = await tool.execute("draft", { action: "draft", draft: { ...draft, workspace } });
			expect(result.details).toMatchObject({ namespaceEligibility: "omitted" });
			expect(JSON.stringify(result)).not.toContain(token);
			await expect(
				tool.execute("invalid", { action: "draft", draft: { ...draft, workspace, namespace: "system" } }),
			).rejects.toThrow("Namespace is omitted");
		}
		const incidentDraft = { ...draft, type: "Incident Support", topic: "Complete Outage" };
		await expect(
			tool.execute("invalid", { action: "draft", draft: { ...incidentDraft, topic: "Billing" } }),
		).rejects.toThrow("Choose Topic");
		await expect(
			tool.execute("invalid", { action: "draft", draft: { ...draft, workspace: "Administration" } }),
		).rejects.toThrow("exact Namespace");
		const fixed = await tool.execute("draft", {
			action: "draft",
			draft: { ...draft, workspace: "Shared Configuration", namespace: "shared" },
		});
		expect(fixed.details).toMatchObject({ namespaceEligibility: "verified" });
		const dynamic = { ...draft, workspace: "Client-Side Defense", namespace: "example-app" };
		const preview = await tool.execute("draft", { action: "draft", draft: dynamic });
		expect(preview.details).toMatchObject({ namespaceEligibility: "verified" });
		await expect(
			tool.execute("invalid", { action: "draft", draft: { ...dynamic, namespace: "shared" } }),
		).rejects.toThrow("unavailable");
		await expect(
			tool.execute("invalid", { action: "draft", draft: { ...dynamic, namespace: "missing-app" } }),
		).rejects.toThrow("available");
		expect(calls.map(url => url.pathname)).toEqual([
			"/api/web/namespaces",
			"/api/web/namespaces",
			"/api/web/namespaces",
		]);
	});

	it("marks inaccessible namespace eligibility without changing scope", async () => {
		const { tool, calls } = fixture(() => new Response(null, { status: 403 }));
		const result = await tool.execute("draft", {
			action: "draft",
			draft: { ...draft, workspace: "Observability", namespace: "example-app" },
		});
		expect(result.details).toMatchObject({ namespaceEligibility: "unverified" });
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Namespace eligibility is unverified") });
		expect(calls).toHaveLength(1);
	});

	it("discards an in-flight draft or read after a context change, even after returning", async () => {
		for (const action of ["draft", "list"] as const) {
			const response = Promise.withResolvers<Response>();
			const { settings, tool, calls } = fixture(() => response.promise);
			const request =
				action === "list"
					? tool.execute("list", { action })
					: tool.execute("draft", {
							action,
							draft: { ...draft, workspace: "Observability", namespace: "example-app" },
						});
			expect(calls).toHaveLength(1);
			setContextExecutionDelegatedTenant(settings, base);
			setContextExecutionDelegatedTenant(settings, base);
			response.resolve(Response.json({ items: [] }));
			await expect(request).rejects.toThrow("XC login profile changed");
		}
	});

	it("lists tenant-wide Support cases through the managed client collection", async () => {
		const delegated = { routeName: "managed-example", tenantId: "expected-fixture-id" };
		const prefix = `/managed_tenant/${delegated.routeName}`;
		const { settings, tool, calls } = fixture(url =>
			url.pathname === prefix + managedCollection
				? Response.json({
						items: [
							{ ...row, tenant: "unrelated-fixture-id" },
							{ ...row, tenant: delegated.tenantId },
						],
						errors: [],
					})
				: new Response(null, { status: 403 }),
		);
		setContextExecutionDelegatedTenant(settings, base + prefix, delegated);
		const result = await tool.execute("list", { action: "list", scope: "admin" });
		expect(result.details).toMatchObject({
			tenant: delegated.routeName,
			scope: "admin",
			partial: true,
			cases: [expect.objectContaining({ caseId: "12345" })],
		});
		expect(calls.map(url => url.pathname + url.search)).toEqual([prefix + managedCollection + "?report_fields=spec"]);
	});

	it("reads the exact case and preserves the reply denial within the managed route", async () => {
		const delegated = { routeName: "managed-example", tenantId: "expected-fixture-id" };
		const prefix = `/managed_tenant/${delegated.routeName}`;
		const detailPath = `${prefix}${managedCollection}/12345`;
		const { settings, fetch, calls } = fixture(url =>
			url.pathname === detailPath
				? Response.json({
						metadata: { name: row.name, namespace: "system" },
						system_metadata: { tenant: delegated.tenantId },
						spec: caseSpec,
					})
				: new Response(null, { status: url.pathname === prefix + commentsRoute ? 403 : 500 }),
		);
		setContextExecutionDelegatedTenant(settings, base + prefix, delegated);
		const service = new SupportService(settings, captureContextExecution(settings), fetch);
		const detail = await service.execute({ action: "get", caseId: "12345" });
		expect(detail.case).toMatchObject({ caseId: "12345", objectName: row.name, tenantId: delegated.tenantId });
		const thread = await readSupportThread(service, detail.case, new AbortController().signal);
		expect(thread).toMatchObject({ coverage: "unavailable", problem: expect.stringContaining("HTTP 403") });
		expect(calls.map(url => url.pathname)).toEqual([detailPath, prefix + commentsRoute]);
	});

	it("rejects the managed client Support collection on an operating API client", () => {
		const { fetch, calls } = fixture(() => Response.json({ items: [] }));
		const client = new XCSHApiClient({ apiUrl: base, apiToken: token, fetch });
		expect(() => client.readSupport(managedCollection + "?report_fields=spec")).toThrow("Unsupported");
		expect(calls).toHaveLength(0);
	});

	it("keeps delegated reads on the managed route and withholds mismatched rows", async () => {
		const delegated = { routeName: "managed-example", tenantId: "expected-fixture-id" };
		const { settings, tool, calls } = fixture(() =>
			Response.json({
				items: [
					{ ...row, tenant: "unrelated-fixture-id" },
					{ ...row, tenant: delegated.tenantId },
				],
			}),
		);
		setContextExecutionDelegatedTenant(settings, `${base}/managed_tenant/${delegated.routeName}`, delegated);
		const result = await tool.execute("list", { action: "list" });
		expect(result.details).toMatchObject({
			tenant: delegated.routeName,
			partial: true,
			cases: [expect.objectContaining({ caseId: "12345" })],
		});
		expect(calls[0]?.pathname).toBe(`/managed_tenant/${delegated.routeName}${collection}`);
	});
});

describe("latest Support reply follow-up", () => {
	const question =
		"What did F5 Support say most recently on that same case, and what should I do next? Cite the timestamp.";

	it("cites the latest comment without inventing a Support author", async () => {
		const { tool, settings, calls } = fixture(url =>
			url.pathname === commentsRoute
				? Response.json({
						all_comments_returned: true,
						comments: [
							{
								comment_id: "latest-fixture-comment",
								created_at: "2026-01-01T00:00:00Z",
								author_name: "Example reporter",
								plain_text: "The example observation is ready for review.",
							},
						],
					})
				: Response.json({ metadata: row, spec: caseSpec }),
		);
		await tool.execute("get", { action: "get", caseId: "12345" });
		const answer = tool[kPrepareLatestSupportReply](question)?.();
		expect(answer).toContain("No loaded comment is verified as an F5 Support reply.");
		expect(answer).toContain("2026-01-01T00:00:00Z");
		expect(answer).toContain("latest-fixture-comment");
		expect(answer).toContain("The example observation is ready for review.");
		expect(answer).toContain("Recommended next step");
		expect(tool[kPrepareLatestSupportReply]("What did F5 Support say most recently on case 456?")).toBeUndefined();
		expect(calls).toHaveLength(2);
		setContextExecutionDelegatedTenant(settings, base);
		expect(tool[kPrepareLatestSupportReply](question)?.()).toContain(
			"Open a Support case in the active XC login profile",
		);
	});

	it("shows a recent F5-domain comment separately and qualifies partial coverage", async () => {
		const { tool, calls } = fixture(url =>
			url.pathname === commentsRoute
				? Response.json({
						all_comments_returned: false,
						comments: [
							{
								comment_id: "customer-newest",
								created_at: "2026-01-01T00:00:01Z",
								plain_text: "Customer update.",
							},
							{
								comment_id: "f5-older",
								created_at: "2025-12-31T23:00:00Z",
								author_email: "synthetic@f5.com",
								plain_text: "F5-domain update.",
							},
						],
					})
				: Response.json({ metadata: row, spec: caseSpec }),
		);
		await tool.execute("get", { action: "get", caseId: "12345" });
		const count = calls.length;
		const answer = tool[kPrepareLatestSupportReply](question)?.();
		expect(answer).toContain("Newest loaded comment");
		expect(answer).toContain("customer-newest");
		expect(answer).toContain("Newest loaded F5-domain comment");
		expect(answer).toContain("f5-older");
		expect(answer).toContain("Support role unverified");
		expect(answer).toContain("Conversation coverage: partial");
		expect(answer).not.toContain("synthetic@");
		expect(calls).toHaveLength(count);
	});
});

describe("/support", () => {
	beforeAll(async () => {
		await initTheme();
	});
	it("opens the standard list, reads provider detail and comments, and offers explicit admin access", async () => {
		const { settings, fetch, calls } = fixture(url => {
			if (url.pathname === collection) return Response.json({ items: [row], errors: [{}] });
			if (url.pathname === `${collection}/12345`)
				return Response.json({ metadata: { name: row.name }, spec: caseSpec });
			if (url.pathname === commentsRoute)
				return Response.json({ all_comments_returned: true, comments: [{ plain_text: "Fixture comment" }] });
			return new Response(null, { status: 403 });
		});
		const { context, screens, errors } = slashContext(settings, ["\x0f", "\x13", undefined]);
		await handleSupport("", context, fetch);
		expect(errors).toEqual([]);
		expect(screens.join("\n")).toContain("Loading support requests");
		expect(screens.join("\n")).toContain("Partial results");
		expect(screens.join("\n")).toContain("Fixture comment");
		expect(screens.join("\n")).toContain("Provider case ID: 12345");
		expect(screens.join("\n")).toContain("tenant-wide support tickets was denied");
		expect(calls.map(url => url.pathname)).toEqual([
			collection,
			`${collection}/12345`,
			commentsRoute,
			adminCollection,
		]);
	});

	it("verifies an inline ticket before opening its conversation in the active tenant", async () => {
		const { settings, fetch, calls } = fixture(url =>
			url.pathname === commentsRoute
				? Response.json({
						all_comments_returned: true,
						comments: [{ comment_id: "one", plain_text: "Case reply", author_name: "Reporter" }],
					})
				: Response.json({ metadata: { name: "example-object" }, spec: caseSpec }),
		);
		const { context, errors } = slashContext(settings, []);
		const ready = Promise.withResolvers<string>();
		context.openArtifactConversation = (_label, _content, onClose) => ({
			update(content) {
				if (content.messages.length) ready.resolve(content.messages[0]!.text);
			},
			close: onClose,
			focus() {},
			visible: () => true,
		});
		const item = { caseId: "12345", objectName: "example-object" };
		expect(openSupportTranscriptTicket(context, { tenant: "another-tenant", item }, { fetch })).toBeUndefined();
		expect(errors).toHaveLength(1);
		expect(calls).toHaveLength(0);
		const view = openSupportTranscriptTicket(context, { tenant: "example-tenant", item }, { fetch });
		try {
			expect(await ready.promise).toBe("Case reply");
			expect(calls.map(url => url.pathname)).toEqual([`${collection}/12345`, commentsRoute]);
		} finally {
			view?.close();
		}
	});

	it("keeps Closed selected when switching to the tenant-wide requests", async () => {
		const { settings, fetch, calls } = fixture(() => Response.json({ items: [row] }));
		const { context, screens } = slashContext(settings, [["\x1b[D", " ", "\x1b[A", "\r", "\x13"], undefined]);
		await handleSupport("list", context, fetch);
		const standard = screens.map(Bun.stripANSI).find(screen => screen.includes("Synthetic case"));
		const tenant = screens.map(Bun.stripANSI).find(screen => screen.includes("No cases to show."));
		expect(standard).toContain(`${theme.checkbox.checked} My Tickets`);
		expect(tenant).toContain(`${theme.checkbox.unchecked} My Tickets`);
		expect(tenant).toContain("Closed ▾");
		expect(calls.map(url => url.pathname)).toEqual([collection, adminCollection]);
	});

	it.each(["escape", "new-context"])("discards a delayed list after %s", async action => {
		const pending = Promise.withResolvers<Response>();
		const { settings, fetch, calls } = fixture(() => pending.promise);
		const { context } = slashContext(settings, []);
		context.showHookCustom = async <T>(factory: Parameters<InteractiveModeContext["showHookCustom"]>[0]) => {
			const completion = Promise.withResolvers<T>();
			const ui = { terminal: { rows: 24 }, requestRender() {} } as TUI;
			const component = await factory(ui, theme, {} as never, value => completion.resolve(value as T));
			expect(component.render(78).join("\n")).toContain("Loading support requests");
			if (action === "escape") component.handleInput?.("\x1b");
			else setContextExecutionDelegatedTenant(settings, base, { routeName: "other", tenantId: "other" });
			const result = await completion.promise;
			pending.resolve(Response.json({ items: [row] }));
			await Bun.sleep(0);
			expect(component.render(78).join("\n")).not.toContain("Synthetic case");
			return result;
		};
		await handleSupport("list", context, fetch);
		expect(calls).toHaveLength(1);
	});

	it("previews a namespace-free draft with the same validation and zero HTTP requests", async () => {
		const { settings, fetch, calls } = fixture(() => {
			throw new Error("Unexpected network access");
		});
		const { context, screens, errors } = slashContext(settings, [
			"Other",
			"Technical Support",
			"Product Question",
			"Normal",
			draft.subject,
			draft.productData,
			"Preview draft",
		]);
		await handleSupport("draft", context, fetch);
		const report = screens.at(-1) ?? "";
		expect(report).toContain("Support draft preview");
		expect(report).toContain("Product Data");
		expect(report).not.toContain(token);
		expect(report).not.toContain("Namespace:");
		expect(errors).toEqual([]);
		expect(calls).toHaveLength(0);
	});

	it("limits Topics to the selected Type, explains an unverified Namespace, and preserves the UTC cutoff", async () => {
		const { settings, fetch, calls } = fixture(url =>
			url.pathname === "/api/web/namespaces"
				? new Response(null, { status: 403 })
				: Response.json({ all_comments_returned: true, comments: [] }),
		);
		const { context, screens, errors } = slashContext(settings, [
			"Client-Side Defense",
			"Enter namespace (eligibility unverified)",
			"example-app",
			"Technical Support",
			"Product Question",
			"Normal",
			draft.subject,
			draft.productData,
			"Preview draft",
		]);
		await handleSupport("draft", context, fetch);
		const topicMenu = screens.find(screen => screen.startsWith("Topic\n"));
		expect(topicMenu).toContain("Product Question");
		expect(topicMenu).not.toContain("Billing");
		expect(screens.at(-1)).toContain("Namespace eligibility is unverified");
		expect(calls.map(url => url.pathname)).toEqual(["/api/web/namespaces", "/api/web/namespaces"]);
		await handleSupport(`comments example-object ${cursor}`, context, fetch);
		expect(calls.at(-1)?.searchParams.get("created_until_timestamp")).toBe(cursor);
		await handleSupport("comments example-object 2026-02-30T12:00:00Z", context, fetch);
		expect(errors).toEqual([expect.stringContaining("UTC RFC 3339")]);
		expect(calls).toHaveLength(3);
	});

	it("discards a draft when the context changes during input", async () => {
		const { settings, fetch, calls } = fixture(() => {
			throw new Error("Unexpected network access");
		});
		const { context, screens, errors } = slashContext(settings, [
			"Automation",
			"Technical Support",
			"Product Question",
			"Normal",
			draft.subject,
		]);
		context.showHookEditor = async () => {
			setContextExecutionDelegatedTenant(settings, base);
			return draft.productData;
		};
		await handleSupport("draft", context, fetch);
		expect(screens.join("\n")).not.toContain("Support draft preview");
		expect(errors).toEqual([expect.stringContaining("XC login profile changed")]);
		expect(calls).toHaveLength(0);
	});

	it("parses explicit case identifiers and the optional comment cutoff", () => {
		expect(parseSupportArgs("get 12345")).toEqual({ action: "get", caseId: "12345" });
		expect(parseSupportArgs(`comments example-object ${cursor}`)).toEqual({
			action: "comments",
			objectName: "example-object",
			createdUntilTimestamp: cursor,
		});
		expect(() => parseSupportArgs("list admin extra")).toThrow("/support");
	});
});
