import type { ConsoleProxy } from "./proxy";

export class SurveySessionExpired extends Error {
	constructor() {
		super("The local Console survey session expired.");
	}
}

export function createSurveySession<T extends { proxy: ConsoleProxy; close(): Promise<void> }>(
	open: (dashboard?: string) => Promise<T>,
	signal: AbortSignal,
	onExpiry: (replaying: boolean) => Promise<void>,
) {
	let session: T | undefined;
	let dashboard: string | undefined;
	const close = async () => {
		const previous = session;
		session = undefined;
		await previous?.close();
	};
	return {
		close,
		async use<R>(visit: (session: T) => Promise<R>, selectedDashboard?: string): Promise<R> {
			if (session && (dashboard !== selectedDashboard || Date.now() >= session.proxy.expires * 1000)) await close();
			dashboard = selectedDashboard;
			for (const replayed of [false, true]) {
				signal.throwIfAborted();
				session ??= await open(dashboard);
				try {
					return await visit(session);
				} catch (error) {
					signal.throwIfAborted();
					if (!(error instanceof SurveySessionExpired)) throw error;
					await close();
					await onExpiry(!replayed);
					if (replayed) throw error;
				}
			}
			throw new SurveySessionExpired();
		},
	};
}
