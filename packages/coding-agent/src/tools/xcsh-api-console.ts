import {
	type ConsoleApiIdentity,
	type ConsoleContext,
	type ConsoleLink,
	resolveConsoleApiIdentity,
} from "../internal-urls/console-links";

export const consoleRowLimit = 20;
export interface ConsoleApiRows {
	named?: ConsoleApiIdentity;
	list?: ConsoleApiIdentity;
	rows: ConsoleApiIdentity[];
}
export interface ConsoleCardLinks {
	named?: ConsoleLink;
	list?: ConsoleLink;
	rows: { label: string; link: ConsoleLink }[];
}
const identities = new WeakMap<object, ConsoleApiRows>();
const cards = new WeakMap<
	object,
	{ sessionId: string; calls: Map<string, { requestId: string; links: ConsoleCardLinks }> }
>();

export function withConsoleRows<T extends object>(result: T, rows: ConsoleApiRows): T {
	if (rows.named || rows.list || rows.rows.length) identities.set(result, rows);
	return result;
}
export function consoleRows(result: object) {
	return identities.get(result);
}

export function publishConsoleCard(
	owner: object,
	sessionId: string,
	callId: string,
	requestId: string,
	context: ConsoleContext,
	captured: ConsoleApiRows,
	isVisible: (text: string) => boolean,
): void {
	function resolve(identity: ConsoleApiIdentity | undefined) {
		const link = identity && resolveConsoleApiIdentity(context, identity);
		return link && isVisible(link.url) ? link : undefined;
	}
	const named = resolve(captured.named);
	const list = resolve(captured.list);
	const rows = captured.rows.slice(0, consoleRowLimit).flatMap(identity => {
		const link = resolve(identity);
		const label = [identity.namespace, identity.name].filter(Boolean).join("/");
		return link && label && isVisible(label) ? [{ label, link }] : [];
	});
	if (!named && !list && !rows.length) return;
	let page = cards.get(owner);
	if (page?.sessionId !== sessionId) {
		page = { sessionId, calls: new Map() };
		cards.set(owner, page);
	}
	page.calls.set(callId, { requestId, links: { named, list, rows } });
}

export function consoleCardLinks(owner: object, sessionId: string, callId: string, requestId: unknown) {
	const page = cards.get(owner);
	if (page?.sessionId !== sessionId) return undefined;
	const item = page.calls.get(callId);
	return item?.requestId === requestId ? item?.links : undefined;
}
