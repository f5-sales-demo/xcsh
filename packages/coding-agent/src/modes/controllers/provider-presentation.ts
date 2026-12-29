import { getOAuthProviders } from "@f5-sales-demo/pi-ai";

const names: Record<string, string> = {
	anthropic: "Anthropic",
	"openai-codex": "ChatGPT",
	openai: "OpenAI API",
	"google-vertex": "Google Vertex AI",
	vllm: "vLLM",
	ollama: "Ollama",
	"lm-studio": "LM Studio",
	"llama.cpp": "llama.cpp",
};
export function getProviderDisplayName(id: string): string {
	return names[id] ?? getOAuthProviders().find(provider => provider.id === id)?.name ?? id;
}
