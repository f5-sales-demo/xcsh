export const PLAN_ACTIONS = [
	{ id: "implement", label: "Yes, implement this plan", description: "Switch to Default and start coding." },
	{ id: "fresh", label: "Yes, clear context and implement", description: "Fresh thread with this plan." },
	{ id: "stay", label: "No, stay in Plan mode", description: "Continue planning with the model." },
] as const;
export type PlanAction = (typeof PLAN_ACTIONS)[number]["id"];
export const PLAN_IMPLEMENTATION_PROMPT =
	"Implement the approved plan using the tools available in this session, then report what you completed and verified. If a step cannot be carried out here, provide what you can in text and explain what remains blocked. Report only actions you actually performed.";
export const PLAN_TEXT_IMPLEMENTATION_PROMPT =
	"This session has no execution tools. In your reply, deliver the parts of the approved plan that can be completed in text. For steps that require tools, provide a concrete procedure and state that those steps have not been performed.";
export const FRESH_PLAN_PREFIX = `${PLAN_IMPLEMENTATION_PROMPT} Treat the plan below as the source of user intent in this fresh context. Re-read files as needed.`;
export interface ConversationPlan {
	id: string;
	itemId: string;
	revision: number;
	markdown: string;
	status: "pending" | "resolved" | "superseded";
}
export interface PlanImplementation {
	mode: "plan" | "default";
	freshContext: boolean;
	text?: string;
}

/** Incremental stream consumer. Plans are conversation artifacts, never file approvals. */
export class ConversationPlans {
	#buffers = new Map<string, string>();
	#completed = new Set<string>();
	#revision = 0;
	#current?: ConversationPlan;
	get current(): ConversationPlan | undefined {
		return this.#current ? { ...this.#current } : undefined;
	}
	append(itemId: string, delta: string): ConversationPlan | undefined {
		if (this.#completed.has(itemId)) return;
		const text = (this.#buffers.get(itemId) ?? "") + delta;
		this.#buffers.set(itemId, text);
		return this.#consume(itemId, text);
	}
	#consume(itemId: string, text: string, ignoredMarkdown?: string): ConversationPlan | undefined {
		let fence = "";
		let collecting = false;
		const plan: string[] = [];
		for (const line of text.split(/\r?\n/)) {
			const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
			if (marker && !collecting) {
				if (!fence) fence = marker;
				else if (marker[0] === fence[0] && marker.length >= fence.length) fence = "";
				continue;
			}
			if (fence) continue;
			if (!collecting && line.trim() === "<proposed_plan>") {
				collecting = true;
				continue;
			}
			if (collecting && line.trim() === "</proposed_plan>") {
				const markdown = plan.join("\n").trim();
				if (!markdown || markdown === ignoredMarkdown) return;
				this.#completed.add(itemId);
				this.#buffers.delete(itemId);
				if (this.#current) this.#current.status = "superseded";
				const revision = ++this.#revision;
				this.#current = { id: `${itemId}:plan:${revision}`, itemId, revision, markdown, status: "pending" };
				return this.current;
			}
			if (collecting) plan.push(line);
		}
	}
	decide(id: string, action: PlanAction): PlanImplementation | undefined {
		if (
			!PLAN_ACTIONS.some(candidate => candidate.id === action) ||
			this.#current?.id !== id ||
			this.#current.status !== "pending"
		)
			return;
		this.#current.status = "resolved";
		if (action === "stay") return { mode: "plan", freshContext: false };
		return {
			mode: "default",
			freshContext: action === "fresh",
			text: action === "fresh" ? `${FRESH_PLAN_PREFIX}\n\n${this.#current.markdown}` : PLAN_IMPLEMENTATION_PROMPT,
		};
	}
	/** Restore a durable conversation artifact, including a cancelled context switch. */
	restore(plan: ConversationPlan): void {
		this.#current = structuredClone(plan);
		this.#revision = Math.max(this.#revision, plan.revision);
		this.#completed.add(plan.itemId);
		this.#buffers.delete(plan.itemId);
	}
	complete(itemId: string, text: string, ignoredMarkdown?: string): ConversationPlan | undefined {
		if (this.#completed.has(itemId)) return;
		this.#buffers.delete(itemId);
		return this.#consume(itemId, text, ignoredMarkdown);
	}
	reset(): void {
		this.#buffers.clear();
		this.#completed.clear();
		this.#revision = 0;
		this.#current = undefined;
	}
	invalidate(): void {
		if (this.#current?.status === "pending") this.#current.status = "superseded";
		this.#buffers.clear();
	}
}
