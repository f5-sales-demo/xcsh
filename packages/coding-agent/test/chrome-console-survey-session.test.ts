import { expect, test } from "bun:test";
import { createSurveySession, SurveySessionExpired } from "../src/services/chrome-console/survey-session";

test("renews a confirmed local expiry once and preserves other failures", async () => {
	const actions: string[] = [];
	let count = 0;
	const session = createSurveySession(
		async () => {
			const id = ++count;
			actions.push(`open:${id}`);
			return {
				id,
				proxy: { origin: "http://localhost", cookie: "", expires: Date.now() / 1000 + 60, close() {} },
				async close() {
					actions.push(`close:${id}`);
				},
			};
		},
		new AbortController().signal,
		async replaying => {
			actions.push(`expiry:${replaying}`);
		},
	);
	try {
		await expect(
			session.use(async ({ id }) => {
				if (id === 1) throw new SurveySessionExpired();
				return id;
			}),
		).resolves.toBe(2);
		await expect(
			session.use(async () => {
				throw new Error("upstream forbidden");
			}),
		).rejects.toThrow("upstream forbidden");
		await expect(
			session.use(async () => {
				throw new SurveySessionExpired();
			}),
		).rejects.toThrow("expired");
		expect(actions).toEqual([
			"open:1",
			"close:1",
			"expiry:true",
			"open:2",
			"close:2",
			"expiry:true",
			"open:3",
			"close:3",
			"expiry:false",
		]);
	} finally {
		await session.close();
	}
});
