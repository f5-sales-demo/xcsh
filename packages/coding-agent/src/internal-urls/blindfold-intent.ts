import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import { prompt } from "@f5-sales-demo/pi-utils";
import template from "../prompts/system/blindfold-awareness.md" with { type: "text" };

/** Deterministic intent over admitted user task text, never retrieved/model content. */
export function classifyBlindfoldIntent(text: string, previous: boolean): boolean {
	// An explicit discovery call owns its query, including aliases for Blindfold.
	if (/\b(?:call|use|run|invoke)\s+(?:the\s+)?`?search_tool_bm25\b/i.test(text)) return false;
	const automaticCertificateProtocol = "ACME protocol";
	const task = text
		.toLowerCase()
		.replace(/[–—_/-]/g, " ")
		.replace(/\b(?:blind\s+fold|blidnfold|blindflod)\b/g, "blindfold");
	if (
		/\b(?:new topic|unrelated|switch topics|instead talk|forget (?:that|this)|(?:do not|don't|never) (?:use (?:native )?blindfold|blindfold|encrypt))\b/.test(
			task,
		)
	)
		return false;
	// Reading historical instructions is not admission of their encryption task.
	if (
		/^(?:please )?(?:read|summarize|review|translate|quote)\b/.test(task) &&
		/\b(?:articles?|documents?|examples?|tutorials?|commands?|guides?)\b/.test(task) &&
		!/\b(?:and|then|also)\s+(?:encrypt|blindfold|prepare|create)\b/.test(task)
	)
		return false;
	if (/\bvoltshare\b/.test(task) && !/\b(?:replace|migrate|instead)\b/.test(task)) return false;
	if (
		!/\b(?:f5|xcsh|distributed cloud)\b/.test(task) &&
		/\b(?:aws|amazon|azure|google cloud|gcp|kubernetes|cert manager|nginx|apache|iis|cloudflare|vault)\b/.test(task)
	)
		return false;
	if (/\b(?:blindfold(?:ing)?|xcsh blindfold|blindfold secret info)\b/.test(task)) return true;
	const custom =
		/\bbyoc\b/.test(task) ||
		(/\b(?:custom|self signed|bring (?:your|my|our) own)\b/.test(task) && /\b(?:certificates?|certs?)\b/.test(task));
	const formatInput = /\b(?:protected|encrypted) pem\b|\bpkcs\s*#?\s*12\b/.test(task);
	const privateInput =
		/\b(?:protected|encrypted) pem\b|\bpkcs\s*#?\s*12\b|\bcertificate\s*(?:and\s*)?key pair\b|\bprivate keys?\b/.test(
			task,
		);
	const operation =
		/\b(?:import(?:ing)?|prepar(?:e|ing|ation)|encrypt(?:ed|ing|ion)?|upload(?:ing)?|rotate|rotating|rotation)\b/.test(
			task,
		);
	const owned =
		/\b(?:my|our|your|owned|existing|own)\b/.test(task) &&
		/\b(?:certificates?|certs?|secrets?|keys?|inputs?)\b/.test(task);
	// A resource configuration or handshake task can mention an existing certificate as input.
	const certificateAction =
		/\b(?:prepare|import|create|inspect|rotate|replace|delete|remove|upload|encrypt)\s+(?:(?:a|an|the|my|our|its|named|new|existing|self signed|custom|byoc|tls)\s+)*(?:certificates?|certs?|private keys?)\b/;
	const otherTask =
		/\b(?:configure|create|update|check|diagnose|troubleshoot)\b.{0,60}\b(?:load balancers?|tls handshake|https readiness)\b/;
	if (otherTask.test(task) && !certificateAction.test(task) && !formatInput) return false;
	if (custom || formatInput || (privateInput && operation)) return true;
	if (/\bsecrets?\b/.test(task) && /\bencrypt(?:ed|ing|ion)?\b/.test(task)) return true;
	if (
		task.split(/\W+/).includes(automaticCertificateProtocol.split(" ")[0].toLowerCase()) ||
		/\b(?:automatic|automated|managed|let'?s encrypt|public certificate|tls|ssl|handshake)\b/.test(task)
	)
		return false;
	if (owned && operation) return true;
	if (!previous) return false;
	return (
		/^(?:now |also |then |please )?(?:prepare|encrypt|import|upload|create|rotate|replace|delete|remove|verify|validate|inspect|check|use|keep|continue|explain|how|what|can|yes|no)\b/.test(
			task,
		) && /\b(?:it|that|this|same|them|those|offline|certificates?|certs?|key pair|passphrase|bundle)\b/.test(task)
	);
}

export function renderBlindfoldHint(active: boolean): string {
	const content = prompt.render(template, { active });
	if (Buffer.byteLength(content) > 1024) throw new Error("Blindfold awareness hint exceeds 1 KiB");
	return content;
}

/** Session-only intent. Resumed history has no admitted intent; tool selections persist separately. */
export class BlindfoldTaskIntent {
	#sessionId: string | undefined;
	#previous = false;
	#tasks = new WeakMap<AgentMessage, boolean>();

	admit(message: AgentMessage, text: string, sessionId: string): void {
		if (this.#sessionId !== sessionId) {
			this.#sessionId = sessionId;
			this.#previous = false;
			this.#tasks = new WeakMap();
		}
		if (message.role !== "user" || message.attribution === "agent" || this.#tasks.has(message)) return;
		this.#previous = classifyBlindfoldIntent(text, this.#previous);
		this.#tasks.set(message, this.#previous);
	}

	isAdmitted(message: AgentMessage, sessionId: string): boolean {
		return sessionId === this.#sessionId && this.#tasks.get(message) === true;
	}

	context(messages: AgentMessage[], sessionId: string, active: boolean, available: boolean): AgentMessage[] {
		if (!available || sessionId !== this.#sessionId) return messages;
		let index = messages.length - 1;
		while (index >= 0) {
			const message = messages[index];
			if (message.role === "developer" || (message.role === "custom" && message.attribution === "agent"))
				return messages;
			if (message.role === "user") {
				if (message.attribution === "agent") return messages;
				break;
			}
			index--;
		}
		if (index < 0 || !this.isAdmitted(messages[index], sessionId)) return messages;
		const hint: AgentMessage = {
			role: "custom",
			customType: "blindfold-awareness",
			content: renderBlindfoldHint(active),
			display: false,
			attribution: "agent",
			timestamp: messages[index].timestamp,
		};
		return [...messages.slice(0, index), hint, ...messages.slice(index)];
	}
}
