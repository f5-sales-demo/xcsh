/** List configured families and select one before prompting. */
import { createAgentSession } from "@f5-sales-demo/xcsh";

const { session } = await createAgentSession();
try {
	for (const family of session.getAvailableModelFamilies()) console.log(family.id, family.label);
	await session.setModelFamily("litellm/anthropic");
	await session.prompt("Say hello in one sentence.");
} finally {
	await session.dispose();
}
