import type { Page } from "puppeteer-core";
import { type BrowserScreenshotRecord, browserScreenshotHref } from "../browser-screenshots";

export const loadBalancerWalkthroughResource = "http-load-balancer";
const sampleName = "example-load-balancer";
const sampleDomain = "app.example";
const createTab = '[role="tab"]';
const addLabels = ["Add HTTP Load Balancer", "Add Load Balancer"];
const timeout = 18_000;

const steps = [
	{
		label: "Open WAAP Workspace",
		previousLabels: ["WAAP Overview", "WAAP Workspace"],
		instruction: "From Console Home, open **Web App & API Protection**.",
	},
	{
		label: "Open WAAP Configuration",
		previousLabels: ["WAAP Configuration", "Manage Menu"],
		instruction: "Expand **Manage** in the workspace navigation.",
	},
	{
		label: "Locate Load Balancers",
		previousLabels: ["Balancing Resources", "Load Balancers Menu"],
		instruction: "Hover over **Load Balancers** to reveal its submenu.",
	},
	{
		label: "Show Load Balancers",
		previousLabels: ["Balancer Inventory", "HTTP Load Balancers"],
		instruction: "Click **HTTP Load Balancers** to display the list.",
	},
	{
		label: "Create New Load Balancer",
		previousLabels: ["Balancer Draft", "New Load Balancer"],
		instruction: "Click the **Add HTTP Load Balancer** tab above the list to open the new Load Balancer form.",
	},
	{
		label: "Configure Load Balancer",
		previousLabels: ["Balancer Identity", "Required Fields"],
		instruction:
			"Enter your Load Balancer **Name** and **Domains**. The preview uses **example-load-balancer** and **app.example**. Use **Add** in the Domains section to apply each domain, then choose the Load Balancer type and origin settings for your application.",
	},
] as const;

export function loadBalancerWalkthroughCaption(label: string | undefined): string | undefined {
	if (label === undefined) return;
	return steps.find(step => step.label === label || step.previousLabels.some(previous => previous === label))?.label;
}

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
	const unavailable = captures.flatMap(capture => {
		const label = loadBalancerWalkthroughCaption(capture.label);
		if (!label || !capture.error) return [];
		return [`${label} ${capture.error === "settle" ? "did not settle before capture" : "could not be saved"}.`];
	});
	return [
		"Follow these steps to create an HTTP Load Balancer in the F5 Distributed Cloud Console.",
		...steps.map((step, index) => {
			const shot = captures.find(
				capture => capture.path !== undefined && loadBalancerWalkthroughCaption(capture.label) === step.label,
			);
			const evidence = shot ? ` [${step.label}](${browserScreenshotHref(shot)})` : "";
			return `${String(index + 1)}. ${step.instruction}${evidence}`;
		}),
		"",
		"Review the [required fields](xcsh://console/http-load-balancer) and the [create workflow](xcsh://console/http-load-balancer/create) for your configuration.",
		...(status ? ["", status] : []),
		...unavailable.flatMap(message => ["", message]),
	].join("\n");
}

// Bind automation to visible menu controls by name.
function controlExpression(labels: string[], selector?: string) {
	return String.raw`(() => {
		const labels = ${JSON.stringify(labels)};
		const interactive = ${JSON.stringify(selector)} || 'a,button,[role=button],[role=link],[role=menuitem],[tabindex="0"]';
		const normalize = label => label.trim().replace(/\s+/g, " ").toLowerCase();
		const names = labels.map(normalize);
		const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
		const matches = element => [element.getAttribute("aria-label"), element.innerText].some(
			label => label && names.includes(normalize(label)),
		);
		const controls = Array.from(document.querySelectorAll(interactive));
		const named = controls.find(element => visible(element) && matches(element));
		if (named || ${selector !== undefined}) return named;
		// Workspace tiles and submenu headers can contain their title in a nested label.
		const label = Array.from(document.querySelectorAll("span,div,p,strong,h2,h3,h4,aside,section"))
			.find(element => !element.children.length && visible(element) && matches(element));
		return label?.closest(interactive) ?? label;
	})()`;
}
async function control(page: Page, labels: string[], signal: AbortSignal, selector?: string, wait = timeout) {
	const result = await page.waitForFunction(controlExpression(labels, selector), {
		timeout: wait,
		signal,
		polling: 100,
	});
	const element = result.asElement();
	if (!element) {
		await result.dispose();
		throw new Error("No visible Console menu control");
	}
	return element;
}

async function useControl(
	page: Page,
	names: string[],
	action: "click" | "hover",
	signal: AbortSignal,
	selector?: string,
) {
	const element = await control(page, names, signal, selector);
	try {
		signal.throwIfAborted();
		await element[action]();
	} finally {
		await element.dispose();
	}
}

// The current editor uses an unlabeled inline text field within the Domains card.
const domainsCard = String.raw`Array.from(document.querySelectorAll(".tile-header__name"))
	.find(title => title.textContent.trim() === "Domains")?.closest(".card")`;

async function exampleField(page: Page, label: string, signal: AbortSignal) {
	const expression = String.raw`(() => {
		const name = ${JSON.stringify(label.toLowerCase())};
		const normalize = value => value?.trim().replace(/\s*\*$/, "").toLowerCase();
		const named = Array.from(document.querySelectorAll("input")).find(field => {
			if (field.disabled || field.readOnly || !field.getClientRects().length || getComputedStyle(field).visibility !== "visible") return false;
			const labelledBy = field.getAttribute("aria-labelledby")?.split(/\s+/)
				.map(id => document.getElementById(id)?.textContent).join(" ");
			const labels = [field.placeholder, field.name, field.getAttribute("aria-label"),
				labelledBy, ...Array.from(field.labels ?? [], node => node.textContent)];
			return labels.some(value => normalize(value) === name);
		});
		if (named || name !== "domains") return named;
		const candidates = Array.from((${domainsCard})?.querySelectorAll("input") ?? [])
			.filter(field => field.type === "text" && !field.disabled && !field.readOnly && field.getClientRects().length > 0);
		return candidates.length === 1 ? candidates[0] : undefined;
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

async function revealLoadBalancerSubmenu(page: Page, signal: AbortSignal) {
	for (let attempt = 0; attempt < 3; attempt++) {
		signal.throwIfAborted();
		await page.mouse.move(1, 1);
		await useControl(page, ["Load Balancers"], "hover", signal);
		const submenu = await control(page, ["HTTP Load Balancers"], signal, undefined, 2500).catch(() => undefined);
		if (submenu) {
			await submenu.dispose();
			return;
		}
	}
	signal.throwIfAborted();
	throw new Error("The Load Balancers submenu did not stay open");
}

async function clickLoadBalancerSubmenu(page: Page, signal: AbortSignal) {
	const selector = controlExpression(["HTTP Load Balancers"]);
	// Activate the live item without moving the pointer away from the hover menu.
	for (let attempt = 0; attempt < 2; attempt++) {
		await revealLoadBalancerSubmenu(page, signal);
		signal.throwIfAborted();
		const activated = await page.evaluate(`(() => {
			const item = ${selector};
			if (!item) return false;
			setTimeout(() => item.click(), 0);
			return true;
		})()`);
		if (activated) return;
	}
	throw new Error("The Load Balancers submenu closed before selection");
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
		() => revealLoadBalancerSubmenu(page, signal),
		async () => {
			await clickLoadBalancerSubmenu(page, signal).catch(() => signal.throwIfAborted());
			const tab = await control(page, addLabels, signal, createTab, 4000).catch(() => undefined);
			await tab?.dispose();
			if (!tab || new URL(page.url()).pathname.split(";")[0]?.replace(/\/$/, "") !== listPath) {
				await page.goto(new URL(listPath, page.url()).href, { waitUntil: "domcontentloaded", timeout, signal });
				await (await control(page, addLabels, signal, createTab)).dispose();
			}
		},
		async () => {
			await useControl(page, addLabels, "click", signal, createTab);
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
