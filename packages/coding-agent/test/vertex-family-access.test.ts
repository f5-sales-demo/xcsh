import { expect, it } from "bun:test";
import type { ModelRegistry } from "../src/config/model-registry";
import { authorizeModelFamilyRequest, validateModelFamily } from "../src/routing/model-families";
import { GEMINI_FAMILY_ROUTES, VERTEX_FAMILY_ID, VertexFamilyAccess } from "../src/routing/vertex-family-access";

function fixture() {
	let project = "fixture-a";
	let loginId = "first-login";
	let token = "fake-token";
	let time = 1;
	const requests: Array<{ model: string; level: string }> = [];
	const responses = new Map<string, { status: number; reason?: string }>();
	const access = new VertexFamilyAccess(
		{
			getProject: () => project,
			getSelection: () => (loginId ? { id: 1, loginId } : undefined),
			getToken: async () => token,
			now: () => time,
			fetch: async (url, init) => {
				expect(url).toStartWith(`https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/`);
				expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token}`);
				const model = url.match(/models\/([^:]+):streamGenerateContent/)![1];
				const level = JSON.parse(String(init?.body)).generationConfig.thinkingConfig.thinkingLevel;
				requests.push({ model, level });
				const reply = responses.get(model);
				return reply
					? Response.json({ error: { details: [{ reason: reply.reason }] } }, { status: reply.status })
					: new Response("data: {}", { headers: { "Content-Type": "text/event-stream" } });
			},
		},
		GEMINI_FAMILY_ROUTES,
	);
	return {
		access,
		requests,
		responses,
		setProject: (value: string) => {
			project = value;
		},
		setLogin: (value: string) => {
			loginId = value;
		},
		setToken: (value: string) => {
			token = value;
		},
		advance: (ms: number) => {
			time += ms;
		},
	};
}

it("inspects without network and binds successful reviews to the project and login record", async () => {
	const f = fixture();
	expect(f.access.inspect("session").recovery).toBe("refresh");
	expect(f.requests).toEqual([]);
	const review = await f.access.review("session");
	expect(Object.values(review.models).map(model => model?.id)).toEqual([
		"gemini-helium",
		"gemini-4-neon",
		"gemini-4-carbon",
	]);
	expect(f.requests).toHaveLength(6);
	const binding = review.credentialBinding;
	f.setToken("rotated-token");
	expect((await f.access.review("session")).credentialBinding).toBe(binding);
	expect(f.requests).toHaveLength(6);
	f.advance(2 * 60 * 60 * 1000);
	expect(f.access.inspect("session").recovery).toBe("refresh");
	expect((await f.access.review("session")).credentialBinding).toBe(binding);
	f.setProject("fixture-b");
	expect(f.access.inspect("session").recovery).toBe("refresh");
	expect((await f.access.review("session")).credentialBinding).not.toBe(binding);
	f.setLogin("");
	expect(f.access.inspect("session").recovery).toBe("login");
	f.setLogin("second-login");
	expect(f.access.inspect("session").recovery).toBe("refresh");
});

it("offers an eligible alternative on model-access denial and preserves both Hydrogen efforts", async () => {
	const f = fixture();
	for (const model of ["gemini-helium", "gemini-4-neon"]) {
		f.responses.set(model, { status: 403, reason: "MODEL_ACCESS_DENIED" });
	}
	const review = await f.access.review("session");
	expect(review.fallback).toEqual(["utility", "balanced"]);
	expect(review.models.utility?.id).toBe("gemini-4-hydrogen");
	expect(review.models.balanced?.id).toBe("gemini-4-hydrogen");
	expect(f.requests.filter(({ model }) => model === "gemini-4-hydrogen").map(({ level }) => level)).toEqual([
		"LOW",
		"MEDIUM",
	]);
	f.responses.set("gemini-helium", { status: 429 });
	expect((await f.access.review("session", true)).recovery).toBe("refresh");
	expect(f.access.inspect("session").models.utility).toBeUndefined();
	f.responses.set("gemini-helium", { status: 401 });
	expect((await f.access.review("session", true)).recovery).toBe("login");
});

it("reports project permission separately and leaves the denied tier unavailable", async () => {
	const f = fixture();
	f.responses.set("gemini-helium", { status: 403, reason: "IAM_PERMISSION_DENIED" });
	const review = await f.access.review("session");
	expect(review.recovery).toBe("unqualified");
	expect(review.unavailable).toEqual(["utility"]);
	expect(review.models.utility).toBeUndefined();
	expect(review.error).toContain("Vertex AI User");
});

it("rejects a project change between review and apply and binds the exact project for inference", async () => {
	const f = fixture();
	const registry = { vertexFamilyAccess: f.access } as ModelRegistry;
	const first = await f.access.review("session");
	f.setProject("fixture-b");
	await expect(validateModelFamily(registry, "session", VERTEX_FAMILY_ID, first, false)).rejects.toThrow(
		"approved routes changed",
	);
	const reviewed = f.access.inspect("session");
	const { models, selection } = await validateModelFamily(registry, "session", VERTEX_FAMILY_ID, reviewed, false);
	f.setToken("refreshed-token");
	expect(await authorizeModelFamilyRequest(registry, "session", selection, models.utility)).toMatchObject({
		apiKey: "refreshed-token",
		project: "fixture-b",
	});
	f.setLogin("second-login");
	await f.access.review("session");
	await expect(authorizeModelFamilyRequest(registry, "session", selection, models.utility)).rejects.toThrow(
		"credential changed",
	);
});
