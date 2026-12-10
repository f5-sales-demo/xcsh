import { asRecord } from "@f5-sales-demo/pi-utils";
import { WHOAMI_PATH } from "./xcsh-api-paths";

export function nonblankString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.trim() === value ? value : undefined;
}

export interface ConnectedAccountLookup {
	readonly apiBase: string;
	readonly apiToken: string;
	readonly contextName: string;
	readonly source: "local" | "global";
	readonly controller: AbortController;
	readonly identifiers: Promise<ReadonlySet<string> | undefined>;
}

export async function discoverConnectedAccount(
	apiBase: string,
	apiToken: string,
	signal: AbortSignal,
): Promise<ReadonlySet<string> | undefined> {
	try {
		const response = await fetch(`${apiBase}${WHOAMI_PATH}`, {
			method: "GET",
			headers: { Authorization: `APIToken ${apiToken}`, Accept: "application/json" },
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return undefined;
		}
		const account = asRecord(await response.json());
		// WhoAmI's GetUserRoleResponse names the regular account type USER and
		// its username field name. Its email field is a separate attribute.
		if (account?.type !== "USER") return undefined;
		const identifiers = [nonblankString(account.name), nonblankString(account.user_uuid)].filter(
			(identifier): identifier is string => identifier !== undefined,
		);
		return identifiers.length > 0 ? new Set(identifiers) : undefined;
	} catch {
		return undefined;
	}
}
