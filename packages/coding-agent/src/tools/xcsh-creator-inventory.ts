import { asRecord } from "@f5-sales-demo/pi-utils";
import { type ConnectedAccountLookup, nonblankString } from "../services/xcsh-connected-account";

export const CONNECTED_ACCOUNT_UNAVAILABLE = "I couldn’t identify the account behind this API key.";

export const CREATOR_COLLECTION_PATH = /^\/api\/config\/namespaces\/([a-zA-Z0-9_-]+)\/[a-z][a-z0-9_]*$/;

function creatorMatch(item: Record<string, unknown>, identifiers: ReadonlySet<string>): boolean | undefined {
	const creators = [item.creator_id, asRecord(item.system_metadata)?.creator_id]
		.map(nonblankString)
		.filter((creator): creator is string => creator !== undefined);
	if (creators.length === 0) return undefined;
	if (creators.every(creator => identifiers.has(creator))) return true;
	if (creators.every(creator => !identifiers.has(creator))) return false;
	return undefined;
}

function resourceScope(item: Record<string, unknown>, key: "name" | "namespace"): string | undefined {
	const direct = nonblankString(item[key]);
	const nested = nonblankString(asRecord(item.metadata)?.[key]);
	return direct && nested && direct !== nested ? undefined : (direct ?? nested);
}

export async function listConnectedAccountResources(
	lookup: ConnectedAccountLookup,
	path: string,
	namespace: string,
	signal?: AbortSignal,
): Promise<
	| { error: "identity" | "cancelled" }
	| {
			namespace: string;
			items: { name: string; namespace: string }[];
			complete: boolean;
			listingsComplete: boolean;
			unknownAttribution: number;
	  }
> {
	const contextSignal = signal ? AbortSignal.any([lookup.controller.signal, signal]) : lookup.controller.signal;
	const identifiers = await lookup.identifiers;
	if (contextSignal.aborted) return { error: "cancelled" };
	if (!identifiers) return { error: "identity" };
	const requestSignal = AbortSignal.any([contextSignal, AbortSignal.timeout(30_000)]);
	const get = async (suffix: string) => {
		try {
			const response = await fetch(`${lookup.apiBase}${suffix}`, {
				method: "GET",
				headers: { Authorization: `APIToken ${lookup.apiToken}`, Accept: "application/json" },
				redirect: "error",
				signal: requestSignal,
			});
			if (!response.ok) {
				await response.body?.cancel();
				return undefined;
			}
			return asRecord(await response.json()) ?? undefined;
		} catch {
			return undefined;
		}
	};
	const seenTokens = new Set<string>();
	const seenItems = new Map<string, boolean | undefined>();
	let unnamedItems = 0;
	let listingsComplete = true;
	let query = "";
	for (let page = 0; page < 100; page++) {
		const listing = await get(path + query);
		if (
			!listing ||
			(listing.items !== undefined && !Array.isArray(listing.items)) ||
			(listing.items === undefined &&
				Object.keys(listing).some(key => key !== "errors" && key !== "next_page_token"))
		) {
			listingsComplete = false;
			break;
		}
		if (listing.errors !== undefined && (!Array.isArray(listing.errors) || listing.errors.length > 0)) {
			listingsComplete = false;
		}
		for (const entry of listing.items ?? []) {
			const item = asRecord(entry);
			const name = item && resourceScope(item, "name");
			// Detail paths take a single resource name. In particular, never
			// follow paths or URLs from inventory responses.
			if (!item || !name || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name)) {
				unnamedItems++;
				continue;
			}
			const listedNamespace = resourceScope(item, "namespace");
			if (listedNamespace && listedNamespace !== namespace) continue;
			let matched = creatorMatch(item, identifiers);
			if (listedNamespace !== namespace || matched === undefined) {
				const detail = requestSignal.aborted ? undefined : await get(`${path}/${name}`);
				matched =
					detail && resourceScope(detail, "namespace") === namespace && resourceScope(detail, "name") === name
						? creatorMatch(detail, identifiers)
						: undefined;
			}
			if (seenItems.has(name) && seenItems.get(name) !== matched) matched = undefined;
			seenItems.set(name, matched);
		}
		const token = listing.next_page_token;
		if (token === undefined || token === "") break;
		if (typeof token !== "string" || seenTokens.has(token) || page === 99) {
			listingsComplete = false;
			break;
		}
		seenTokens.add(token);
		query = `?${new URLSearchParams({ page_token: token })}`;
	}
	if (contextSignal.aborted) return { error: "cancelled" };
	const items: { name: string; namespace: string }[] = [];
	let unknownAttribution = unnamedItems;
	for (const [name, matched] of seenItems) {
		if (matched) items.push({ name, namespace });
		if (matched === undefined) unknownAttribution++;
	}
	return {
		namespace,
		items,
		complete: listingsComplete && unknownAttribution === 0,
		listingsComplete,
		unknownAttribution,
	};
}
