import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { F5_STATUSPAGE, StatuspageClient } from "../src/services/cloudstatus/statuspage";
import { CloudstatusWatchStore, pollCloudstatus } from "../src/services/cloudstatus/watcher";
import type { FetchFn } from "../src/services/xcsh-api-client";

const time = (minute: number) => Date.UTC(2026, 11, 25, 0, minute);
const notice = (id: string, minute: number, status = "monitoring") => ({
	id,
	name: id,
	status,
	created_at: new Date(time(minute)).toISOString(),
});

async function watchFixture(run: (path: string) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), "xcsh-cloudstatus-watch-"));
	try {
		await run(join(root, "watch.sqlite"));
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

describe("Cloudstatus notice watcher", () => {
	test("silently establishes a baseline, deduplicates concurrent sessions, and catches completed notices on restart", async () => {
		await watchFixture(async path => {
			let incidents = [notice("old", 0), notice("active", 0)];
			let maintenance = [notice("active", 0, "scheduled")];
			const fetch: FetchFn = async (input, init) => {
				const url = new URL(String(input));
				expect(url.origin).toBe(F5_STATUSPAGE);
				expect(new Headers(init?.headers).has("Authorization")).toBe(false);
				return url.pathname.includes("maintenance")
					? Response.json({
							scheduled_maintenances: url.pathname.endsWith("maintenances.json")
								? maintenance
								: [maintenance[0]],
						})
					: Response.json({ incidents });
			};
			const client = new StatuspageClient(undefined, { fetch });
			const one = new CloudstatusWatchStore(path);
			const two = new CloudstatusWatchStore(path);
			expect(await pollCloudstatus(one, client, () => time(1))).toEqual({ notices: [], gaps: [] });
			incidents = [notice("resolved", 2, "resolved"), notice("active", 0), notice("new", 3)];
			maintenance = [notice("active", 0, "scheduled"), notice("new", 3, "completed")];
			const results = await Promise.all([
				pollCloudstatus(one, client, () => time(5)),
				pollCloudstatus(two, client, () => time(5)),
			]);
			expect(results.flatMap(result => result.notices.map(item => `${item.kind}:${item.id}`)).sort()).toEqual([
				"incident:new",
				"incident:resolved",
				"maintenance:new",
			]);
			expect(await pollCloudstatus(two, client, () => time(8))).toEqual({ notices: [], gaps: [] });
		});
	});

	test("retains the checkpoint on a failed feed, reports a history gap, and persists opt-out", async () => {
		await watchFixture(async path => {
			let incidents = [notice("baseline", 0)];
			let fail = false;
			let requestCount = 0;
			const fetch: FetchFn = async input => {
				requestCount++;
				const pathname = new URL(String(input)).pathname;
				if (pathname.includes("maintenance")) {
					if (fail) return new Response("temporarily unavailable", { status: 503 });
					return Response.json({ scheduled_maintenances: [] });
				}
				return Response.json({ incidents: pathname.endsWith("/unresolved.json") ? [] : incidents });
			};
			const client = new StatuspageClient(undefined, { fetch });
			const one = new CloudstatusWatchStore(path);
			await pollCloudstatus(one, client, () => time(1));
			incidents = Array.from({ length: 50 }, (_, index) => notice(`history-${index}`, index + 2, "resolved"));
			fail = true;
			await expect(pollCloudstatus(one, client, () => time(52))).rejects.toThrow("503");
			fail = false;
			const two = new CloudstatusWatchStore(path);
			const result = await pollCloudstatus(two, client, () => time(53));
			expect(result.gaps).toEqual(["incident"]);
			expect(result.notices).toHaveLength(50);
			one.setEnabled(false);
			const before = requestCount;
			expect(two.enabled()).toBe(false);
			expect(await pollCloudstatus(two, client, () => time(54))).toEqual({ notices: [], gaps: [] });
			expect(requestCount).toBe(before);
			two.setEnabled(true);
			expect(one.enabled()).toBe(true);
		});
	});
});
