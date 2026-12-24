import { Container, Input } from "@f5-sales-demo/pi-tui";
import type { XcTenantScope } from "../../services/tenant-session-binding";
import type { ManagedTenantPage } from "../../services/xcsh-delegated-access";
import {
	matchesSelectorKey,
	SelectorDetailPager,
	SelectorGroupSelection,
	selectorFrame,
	selectorFrameContentWidth,
	selectorRow,
} from "./selector-frame";

type LoadPage = (query: string, cursor: string | undefined, signal: AbortSignal) => Promise<ManagedTenantPage>;
const operatingTenant = Symbol("operating tenant");
const actionLabels = {
	next: "Next page",
	previous: "Previous page",
	refresh: "Refresh tenants",
	retry: "Retry discovery",
	manual: "Enter exact tenant route",
} as const;
type TenantAction = keyof typeof actionLabels;
export type ManagedTenantChoice = XcTenantScope | "manual";

export class ManagedTenantPicker extends Container {
	#query = new Input();
	#details = new SelectorDetailPager();
	#selection = new SelectorGroupSelection<string | typeof operatingTenant, TenantAction>();

	get focused(): boolean {
		return this.#query.focused;
	}

	set focused(focused: boolean) {
		this.#query.focused = focused;
	}

	#cursors: (string | undefined)[] = [undefined];
	#page?: ManagedTenantPage;
	#pending?: AbortController;
	#closed = false;

	constructor(
		private readonly title: string,
		private readonly loadPage: LoadPage,
		private readonly done: (scope?: ManagedTenantChoice) => void,
		private readonly requestRender: () => void,
		private readonly rows: () => number,
		initialPage: ManagedTenantPage,
		private readonly message?: string,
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

	#select(scope?: ManagedTenantChoice): void {
		this.dispose();
		this.done(scope);
	}

	#view() {
		const page = this.#page;
		const tenants = page?.kind === "available" ? page.tenants : [];
		const next =
			page?.kind === "available" && page.next && !this.#cursors.includes(page.next) ? page.next : undefined;
		const ids: (string | typeof operatingTenant)[] = [operatingTenant, ...tenants.map(tenant => tenant.tenantId)];
		const actions: TenantAction[] = [];
		if (next) actions.push("next");
		if (page && page.kind !== "available") actions.push("retry");
		if (!this.#pending && this.#cursors.length > 1) actions.push("previous");
		if (page?.kind === "available") actions.push("refresh");
		if (!this.#pending) actions.push("manual");
		const status =
			page?.kind === "unavailable"
				? "Managed tenants are unavailable for this connection."
				: page?.kind === "error"
					? page.message
					: this.#pending
						? "Loading managed tenants…"
						: !tenants.length
							? "No matching managed tenants."
							: "";
		return { tenants, next, ids, actions, status };
	}

	override render(width: number): string[] {
		const { tenants, ids, actions, status } = this.#view();
		const { group } = this.#selection.state;
		const result = this.#selection.result(ids);
		const action = this.#selection.action(actions);
		const tenant = tenants.find(tenant => tenant.tenantId === result);
		const inner = selectorFrameContentWidth(width);
		const rows = this.rows();
		const details = [
			...[this.message, status].filter((value): value is string => !!value),
			...(tenant ? [`Full name: ${tenant.tenantId}`] : ["Use the profile's own tenant."]),
		];
		const body = [
			selectorRow(["Operating tenant"], [inner - 2], group === "results" && result === operatingTenant),
			...tenants.map(value =>
				selectorRow([value.routeName], [inner - 2], group === "results" && value.tenantId === result),
			),
		];
		return selectorFrame(
			width,
			rows,
			this.title,
			"",
			this.#query.render(inner, "Search managed tenants: "),
			body,
			details,
			[],
			{
				detailPager: this.#details,
				stickyBodyRows: 1,
				pickerLayout: {
					actionRows: 4,
					selectedActionIndex: action === undefined ? undefined : actions.indexOf(action),
					confirm: group === "results" ? "use tenant" : action && "select",
					confirmLabels: ["use tenant", "select"],
					cancel: this.#query.getValue() ? "clear search" : "back",
				},
				selectedBodyIndex: ids.indexOf(result ?? operatingTenant),
				actions: actions.map(id =>
					selectorRow([actionLabels[id]], [inner - 2], group === "actions" && id === action),
				),
			},
		);
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		const { tenants, next, ids, actions } = this.#view();
		if (matchesSelectorKey(data, "cancel")) {
			if (!this.#query.getValue()) {
				this.#select();
				return;
			}
			this.#query.setValue("");
			this.#search();
		} else if (this.#selection.handleInput(data, ids, actions)) {
			this.requestRender();
			return;
		} else if (matchesSelectorKey(data, "confirm")) {
			if (this.#selection.state.group === "results") {
				const result = this.#selection.result(ids);
				const tenant = tenants.find(tenant => tenant.tenantId === result);
				if (tenant) this.#select({ kind: "managed", routeName: tenant.routeName, tenantId: tenant.tenantId });
				else if (result === operatingTenant) this.#select({ kind: "operating" });
				return;
			}
			const action = this.#selection.action(actions);
			if (action === "next" && next) this.#cursors.push(next);
			if (action === "previous") this.#cursors.pop();
			if (action === "refresh") this.#cursors = [undefined];
			if (action === "manual") this.#select("manual");
			else if (action) void this.#load();
		} else if (!this.#details.handleInput(data)) {
			const previous = this.#query.getValue();
			this.#query.handleInput(data);
			if (previous !== this.#query.getValue()) this.#search();
		}
		this.requestRender();
	}

	#search(): void {
		this.#selection.focusResults();
		this.#cursors = [undefined];
		void this.#load();
	}
}
