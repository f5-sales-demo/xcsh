import { describe, expect, test, vi } from "bun:test";
import type { Model } from "@f5-sales-demo/pi-ai";
import type { ModelRegistry } from "../src/config/model-registry";
import { createModelFamilyRegistry, type ModelFamilyDefinition } from "../src/routing/model-family-registry";

function model(id: string): Model {
	return { id, provider: "fixture", api: "openai-responses", baseUrl: "https://fixture.example.test" } as Model;
}

function fixture() {
	const models = { utility: model("utility"), balanced: model("balanced"), frontier: model("frontier") };
	const foreign = { ...model("foreign"), provider: "other" };
	const available = Object.values(models);
	const authorize = vi.fn(async (_model: Model) => "fixture");
	const registry = { getApiKey: authorize } as unknown as ModelRegistry;
	const family = {
		name: "Fixture",
		label: "Fixture family",
		connection: "Fixture",
		group: { id: "fixture", label: "Fixture" },
		provider: () => "fixture",
		available: () => available,
		inspect: () => ({ models, plan: models.frontier }),
		review: async () => ({ models, plan: models.frontier }),
	} satisfies ModelFamilyDefinition;
	return { ...createModelFamilyRegistry({ "fixture/new": family }), registry, models, available, foreign, authorize };
}

describe("model family registration contract", () => {
	test("a new family uses shared review, commit, restore, and request authorization", async () => {
		const { review, validate, resolve, authorizeRequest, registry, models, foreign, ids } = fixture();
		expect(ids).toEqual(["fixture/new"]);
		const reviewed = await review(registry, "session", "fixture/new");
		const { selection } = await validate(registry, "session", "fixture/new", reviewed, false);
		expect(resolve(registry, selection)?.models).toEqual(models);
		expect((await authorizeRequest(registry, "session", selection, models.utility)).model).toBe(models.utility);
		await expect(authorizeRequest(registry, "session", selection, foreign)).rejects.toThrow("committed family");
	});

	test("rejects a missing committed tier and a replacement transport with the same ID", async () => {
		const { review, validate, resolve, registry, models, available } = fixture();
		const reviewed = await review(registry, "session", "fixture/new");
		const { selection } = await validate(registry, "session", "fixture/new", reviewed, false);
		available[0] = { ...models.utility, baseUrl: "https://replacement.example.test" };
		expect(resolve(registry, selection)).toBeUndefined();
		available.splice(0, 1);
		expect(resolve(registry, selection)).toBeUndefined();
	});
});

test("the public SDK rejects legacy selectors before initializing a session", async () => {
	const { createAgentSession } = await import("../src/sdk");
	for (const options of [
		{ model: { provider: "fixture", id: "outside" } },
		{ modelPattern: "fixture/outside" },
		{ launchModelScope: ["fixture/outside"] },
		{ modelFamily: "fixture/outside" },
	]) {
		await expect(createAgentSession(options as never)).rejects.toThrow("registered model family");
	}
});
