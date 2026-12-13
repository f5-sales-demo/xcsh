import { listAbliterationModels } from "../../provider-models/abliteration";
import { ABLITERATION_CONSOLE } from "../../providers/abliteration";
import type { OAuthLoginCallbacks } from "./types";

export async function loginAbliteration(options: OAuthLoginCallbacks): Promise<string> {
	options.onAuth({
		url: ABLITERATION_CONSOLE,
		kind: "api-key",
		instructions: "Create or copy an Abliteration project API key in your browser.",
	});
	const key = (
		await options.onPrompt({
			message: "Paste your Abliteration project API key",
			placeholder: "ak_...",
			secret: true,
		})
	).trim();
	options.signal?.throwIfAborted();
	if (!key) throw new Error("An Abliteration project API key is required.");
	options.onProgress?.("Validating Abliteration project API key…");
	await listAbliterationModels(key, options.signal);
	options.signal?.throwIfAborted();
	return key;
}
