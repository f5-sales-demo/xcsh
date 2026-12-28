/** Verify one configured family with a minimal request and report only its resolved route. */
import { completeSimple } from "@f5-sales-demo/pi-ai";
import { ModelRegistry } from "../src/config/model-registry";
import { completeFamilyReview, isModelFamilyId, modelSelector, reviewModelFamily } from "../src/routing/model-families";
import { discoverAuthStorage } from "../src/sdk";

const family = process.argv[2];
if (!isModelFamilyId(family)) throw new Error("Pass a supported model family ID.");

const auth = await discoverAuthStorage();
const registry = new ModelRegistry(auth, undefined, { supportedModelsOnly: true });
const sessionId = crypto.randomUUID();
try {
	const review = await reviewModelFamily(registry, sessionId, family);
	if (!completeFamilyReview(review)) throw new Error(review.error ?? "The family review is incomplete.");
	const model = review.models.balanced;
	const apiKey = await registry.getApiKey(model, sessionId);
	if (!apiKey) throw new Error("Provider authentication is unavailable. Reconnect with /model.");
	const response = await completeSimple(
		model,
		{ messages: [{ role: "user", content: "Reply with exactly UAT_OK.", timestamp: Date.now() }] },
		{ apiKey, maxTokens: 512, signal: AbortSignal.timeout(45_000) },
	);
	const passed =
		response.stopReason === "stop" &&
		response.content.some(block => block.type === "text" && block.text.trim() === "UAT_OK");
	console.log(
		JSON.stringify({
			family,
			selector: modelSelector(model),
			transport: model.api,
			outcome: passed ? "passed" : "failed",
		}),
	);
	if (!passed) process.exitCode = 1;
} finally {
	auth.close();
}
