import { Container, Input } from "@f5-sales-demo/pi-tui";
import type { XcTenantScope } from "../../services/tenant-session-binding";
import type { ManagedTenantPage } from "../../services/xcsh-delegated-access";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	selectorCancelHint,
	selectorCompactRow,
	selectorFrame,
	selectorFrameContentWidth,
	selectorKeys,
} from "./selector-frame";

type LoadPage = (query: string, cursor: string | undefined, signal: AbortSignal) => Promise<ManagedTenantPage>;

export class ManagedTenantPicker extends Container {
	#query = new Input();
	#details = new SelectorDetailPager();

	get focused(): boolean {
		return this.#query.focused;
	}

	set focused(focused: boolean) {
		this.#query.focused = focused;
	}
	#selected = 0;
	#cursors: (string | undefined)[] = [undefined];
	#page?: ManagedTenantPage;
	#pending?: AbortController;
	#closed = false;

	constructor(
		private readonly title: string,
		private readonly loadPage: LoadPage,
		private readonly done: (scope?: XcTenantScope) => void,
		private readonly requestRender: () => void,
		private readonly rows: () => number,
		initialPage: ManagedTenantPage,
	) {
		super();
		this.#page = initialPage;
	}

	dispose(): void {
		this.#closed = true;
		this.#pending?.abort();
	}

	async #load(): Promise<void> {
		this.#pending?.abort();
		const pending = new AbortController();
		this.#pending = pending;
		this.#page = undefined;
		this.#selected = 0;
		this.requestRender();
		let page: ManagedTenantPage;
		try {
			page = await this.loadPage(this.#query.getValue().trim(), this.#cursors.at(-1), pending.signal);
		} catch {
			page = { kind: "error", message: "Unable to load managed tenants." };
		}
		if (this.#closed || this.#pending !== pending) return;
		this.#pending = undefined;
		this.#page = page;
		this.requestRender();
	}

	#select(scope?: XcTenantScope): void {
		this.dispose();
		this.done(scope);
	}

	#options(): { label: string; fullName?: string; select: () => void }[] {
		const options: { label: string; fullName?: string; select: () => void }[] = [
			{ label: "Operating tenant", select: () => this.#select({ kind: "operating" }) },
		];
		const page = this.#page;
		if (page?.kind === "available") {
			for (const tenant of page.tenants) {
				options.push({
					label: tenant.routeName,
					fullName: tenant.tenantId,
					select: () => this.#select({ kind: "managed", routeName: tenant.routeName, tenantId: tenant.tenantId }),
				});
			}
			const next = page.next;
			if (next && !this.#cursors.includes(next)) {
				options.push({
					label: "Next page",
					select: () => {
						this.#cursors.push(next);
						void this.#load();
					},
				});
			}
		} else if (page) {
			options.push({ label: "Retry discovery", select: () => void this.#load() });
		}
		if (this.#cursors.length > 1) {
			options.push({
				label: "Previous page",
				select: () => {
					this.#cursors.pop();
					void this.#load();
				},
			});
		}
		return options;
	}

	override render(width: number): string[] {
		const options = this.#options();
		const fullName = options[this.#selected]?.fullName;
		const contentWidth = selectorFrameContentWidth(width);
		const rows = this.rows();
		const details = this.#details.render(
			fullName ? [`Full name: ${fullName}`] : [],
			contentWidth,
			Math.max(1, Math.floor(rows / 5)),
		);
		const status =
			this.#page?.kind === "unavailable"
				? "Managed tenants are unavailable for this connection."
				: this.#page?.kind === "error"
					? this.#page.message
					: this.#page?.kind === "available" && !this.#page.tenants.length
						? "No matching managed tenants."
						: this.#pending
							? "Loading managed tenants…"
							: "";
		const body = [
			...this.#query.render(contentWidth, "Search managed tenants: ").map(line => selectorCompactRow(line)),
			...options.map((option, index) => selectorCompactRow(option.label, index === this.#selected)),
		];
		return selectorFrame(
			width,
			rows,
			this.title,
			"",
			[],
			body,
			status ? [status] : details,
			[
				`${selectorKeys("up")}/${selectorKeys("down")}: navigate · ${selectorKeys("confirm")}: use tenant`,
				selectorCancelHint("back"),
				...this.#details.hint,
			],
			{ stickyBodyRows: 1, selectedBodyIndex: this.#selected + 1, selectedDetail: "provided" },
		);
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		const options = this.#options();
		if (matchesSelectorKey(data, "cancel")) {
			this.#select();
		} else if (matchesSelectorKey(data, "confirm")) {
			options[this.#selected]?.select();
		} else if (matchesSelectorKey(data, "up")) {
			this.#selected = Math.max(0, this.#selected - 1);
		} else if (matchesSelectorKey(data, "down")) {
			this.#selected = Math.min(options.length - 1, this.#selected + 1);
		} else if (matchesSelectorKey(data, "pageUp")) {
			this.#details.page(-1);
		} else if (matchesSelectorKey(data, "pageDown")) {
			this.#details.page(1);
		} else {
			const previous = this.#query.getValue();
			this.#query.handleInput(data);
			if (previous !== this.#query.getValue()) {
				this.#cursors = [undefined];
				void this.#load();
			}
		}
		this.requestRender();
	}
}
