import { createHash } from "node:crypto";
import { link, lstat, mkdtemp, open, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isEnoent } from "@f5-sales-demo/pi-utils";
import { runReviewedAction } from "../modes/components/reviewed-action-dialog";
import type { InteractiveModeContext } from "../modes/types";
import { type QuotaExportFormat, serializeTenantQuotaReport } from "../services/tenant-quota-report";
import type { TenantQuotaReport } from "../services/tenant-quotas";
import { resolveToCwd } from "../tools/path-utils";

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

async function inspect(destination: string) {
	try {
		const stat = await lstat(destination, { bigint: true });
		if (!stat.isFile()) throw new Error("Choose a regular file as the export destination.");
		return {
			revision: [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(":"),
			size: String(stat.size),
		};
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

export async function exportTenantQuotaReport(
	ctx: InteractiveModeContext,
	report: TenantQuotaReport,
	format: QuotaExportFormat,
	path: string,
	scopeCurrent = () => true,
): Promise<string | undefined> {
	const manager = ctx.sessionManager;
	const id = manager.getSessionId();
	const current = () => ctx.sessionManager === manager && manager.getSessionId() === id && scopeCurrent();
	const requested = resolveToCwd(path, manager.getCwd());
	const parent = await realpath(dirname(requested));
	const destination = join(parent, basename(requested));
	const session = manager.getSessionFile();
	if (
		session &&
		(await realpath(session).catch(error => {
			if (!isEnoent(error)) throw error;
			return session;
		})) === destination
	)
		throw new Error("Choose a destination outside the active session file.");

	const content = serializeTenantQuotaReport(report, format);
	const hash = digest(content);
	const prepare = async () => {
		if (!current()) throw new Error("The session changed. Reopen the quota report.");
		if ((await realpath(dirname(requested))) !== parent) throw new Error("The export directory changed.");
		const before = await inspect(destination);
		return {
			review: {
				identity: `quota-export:${report.observedAt}`,
				scope: `${format.toUpperCase()} · tenant ${report.tenant}`,
				revision: JSON.stringify([destination, before, hash]),
				changes: [
					{
						field: destination,
						before: before ? `${before.size} bytes` : "Absent",
						after: `${Buffer.byteLength(content)} bytes · permissions 0600`,
					},
				],
				consequence: before
					? "Replace the existing local file with the captured quota observation."
					: "Save the captured quota observation to a local file.",
				presentation: {
					purpose: `${format.toUpperCase()} · tenant ${report.tenant}`,
					details: [
						before
							? "Replace the existing local file with the captured quota observation."
							: "Save the captured quota observation to a local file.",
						`Observed ${report.observedAt}`,
						destination,
					],
				},
			},
			target: before,
		};
	};

	const { review } = await prepare();
	const outcome = await runReviewedAction(ctx, "quota export", {
		review,
		resolve: prepare,
		confirmLabel: current => (current.changes[0].before === "Absent" ? "Save quota report" : "Replace file"),
		execute: async before => {
			const directory = await mkdtemp(join(parent, ".xcsh-quota-"));
			const temporary = join(directory, "report");
			try {
				const file = await open(temporary, "wx", 0o600);
				try {
					await file.writeFile(content);
					await file.sync();
				} finally {
					await file.close();
				}
				if ((await prepare()).target?.revision !== before?.revision)
					throw new Error("The destination changed during export. Review it again.");
				if (before) await rename(temporary, destination);
				else await link(temporary, destination);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
	});
	if (outcome === "busy") throw new Error("Another action review is already open.");
	if (outcome === "succeeded") return destination;
}
