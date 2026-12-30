import type { Page } from "puppeteer-core";
import { type BrowserScreenshotRecord, browserScreenshotHref } from "../browser-screenshots";

export const loadBalancerWalkthroughResource = "http-load-balancer";
const sampleName = "example-load-balancer";
const sampleDomain = "app.example";
const addLabels = ["Add HTTP Load Balancer", "Add Load Balancer"];
const timeout = 12_000;

const steps = [
	{ label: "WAAP Workspace", instruction: "From Console Home, open **Web App & API Protection**." },
	{ label: "Manage Menu", instruction: "Expand **Manage** in the workspace navigation." },
	{ label: "Load Balancers Menu", instruction: "Hover over **Load Balancers** to reveal its submenu." },
	{ label: "HTTP Load Balancers", instruction: "Click **HTTP Load Balancers**." },
	{ label: "New Load Balancer", instruction: "Click the **Add HTTP Load Balancer** tab above the list." },
	{
		label: "Required Fields",
		instruction:
			"Fill **Name** and **Domains** using your application values. The preview uses **example-load-balancer** and **app.example**. Choose the load balancer type and the origin settings for your application before submitting.",
	},
] as const;

export function consoleWalkthroughQuestion(question: string): typeof loadBalancerWalkthroughResource | undefined {
	const text = question.trim().replace(/[.!?]+$/, "");
	if (
		/^(?:(?:please|also|now)\s+)*(?:how (?:can|do|should|would) (?:i|we)|(?:can|could|would) you show me how to|show me how to|walk me through)\s+(?:create|add|set up|creating|adding|setting up)\s+(?:(?:a|an|the|new)\s+)*(?:http\s+)?load balancer(?:\s+in\s+(?:(?:the\s+)?(?:(?:f5 xc|xc|f5 distributed cloud)\s+)?console|(?:the\s+)?waap(?: workspace)?))?$/i.test(
			text,
		)
	)
		return loadBalancerWalkthroughResource;
}

export function formatLoadBalancerWalkthrough(captures: readonly BrowserScreenshotRecord[], status?: string): string {
	return [
		"To create an HTTP load balancer in the F5 Distributed Cloud Console:",
		...steps.map((step, index) => {
			const shot = captures.find(capture => capture.label === step.label && capture.path !== undefined);
			const evidence = shot ? ` [${step.label}](${browserScreenshotHref(shot)})` : "";
			return `${String(index + 1)}. ${step.instruction}${evidence}`;
		}),
		"",
		"Review the [required fields](xcsh://console/http-load-balancer) and the [create workflow](xcsh://console/http-load-balancer/create) for your configuration.",
		...(status ? ["", status] : []),
	].join("\n");
}

// Bind automation to visible menu controls by name.
async function control(page: Page, labels: string[], signal: AbortSignal) {
	const expression = String.raw`(() => {
		const labels = ${JSON.stringify(labels)};
		const targets = Array.from(document.querySelectorAll('a,button,[role=button],[role=link],[role=menuitem],[tabindex="0"]'));
		return targets.find(element => {
			const visible = element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
			const label = (element.getAttribute("aria-label") || element.innerText).trim().replace(/\s+/g, " ");
			return visible && labels.includes(label);
		});
	})()`;
	const result = await page.waitForFunction(expression, { timeout, signal });
	const element = result.asElement();
	if (!element) {
		await result.dispose();
		throw new Error("No visible Console menu control");
	}
	return element;
}

async function useControl(page: Page, names: string[], action: "click" | "hover", signal: AbortSignal) {
	const element = await control(page, names, signal);
	try {
		signal.throwIfAborted();
		await element[action]();
	} finally {
		await element.dispose();
	}
}

async function exampleField(page: Page, label: string, signal: AbortSignal) {
	const expression = String.raw`(() => {
		const name = ${JSON.stringify(label.toLowerCase())};
		const normalize = value => value?.trim().replace(/\s*\*$/, "").toLowerCase();
		return Array.from(document.querySelectorAll("input")).find(field => {
			if (field.disabled || field.readOnly || !field.getClientRects().length || getComputedStyle(field).visibility !== "visible") return false;
			const labelledBy = field.getAttribute("aria-labelledby")?.split(/\s+/)
				.map(id => document.getElementById(id)?.textContent).join(" ");
			const labels = [field.placeholder, field.name, field.getAttribute("aria-label"),
				labelledBy, ...Array.from(field.labels ?? [], node => node.textContent)];
			return labels.some(value => normalize(value) === name);
		});
	})()`;
	const handle = await page.waitForFunction(expression, { timeout, signal });
	const field = handle.asElement();
	if (field) return field;
	await handle.dispose();
	throw new Error("Console field is unavailable");
}

async function fillExample(page: Page, label: string, value: string, signal: AbortSignal) {
	const field = await exampleField(page, label, signal);
	try {
		signal.throwIfAborted();
		await field.evaluate(element => (element as unknown as { select: () => void }).select());
		await field.type(value);
		if ((await field.evaluate(element => (element as unknown as { value: string }).value)) !== value)
			throw new Error("Console field did not accept the example");
	} finally {
		await field.dispose();
	}
}

export async function runLoadBalancerWalkthrough(
	page: Page,
	listPath: string,
	capture: (label: string) => Promise<void>,
	signal: AbortSignal,
	isCurrent: () => void,
): Promise<string | undefined> {
	const actions = [
		async () => {
			await useControl(page, ["Web App & API Protection"], "click", signal);
			await (await control(page, ["Manage"], signal)).dispose();
			await (
				await page.waitForFunction('location.pathname.includes("/workspaces/web-app-and-api-protection")', {
					timeout,
					signal,
				})
			).dispose();
		},
		async () => {
			const manage = await control(page, ["Manage"], signal);
			try {
				signal.throwIfAborted();
				if ((await manage.evaluate(element => element.getAttribute("aria-expanded"))) !== "true")
					await manage.click();
			} finally {
				await manage.dispose();
			}
			await (await control(page, ["Load Balancers"], signal)).dispose();
		},
		async () => {
			await useControl(page, ["Load Balancers"], "hover", signal);
			await (await control(page, ["HTTP Load Balancers"], signal)).dispose();
		},
		async () => {
			await useControl(page, ["HTTP Load Balancers"], "click", signal);
			await (
				await page.waitForFunction(`location.pathname === ${JSON.stringify(listPath)}`, { timeout, signal })
			).dispose();
			await (await control(page, addLabels, signal)).dispose();
		},
		async () => {
			await useControl(page, addLabels, "click", signal);
			await (await exampleField(page, "Domains", signal)).dispose();
			await (await exampleField(page, "Name", signal)).dispose();
		},
		async () => {
			await fillExample(page, "Name", sampleName, signal);
			await fillExample(page, "Domains", sampleDomain, signal);
		},
	];
	for (const [index, perform] of actions.entries()) {
		const step = steps[index]!;
		try {
			isCurrent();
			await perform();
			isCurrent();
			await capture(step.label);
		} catch {
			signal.throwIfAborted();
			isCurrent();
			return step.label;
		}
	}
}
