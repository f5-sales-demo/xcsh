import { Ellipsis, truncateToWidth, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { AsyncJobProgress } from "../../async";
import type { AsyncJobSnapshotItem } from "../../session/agent-session";

export const jobKind: Record<AsyncJobSnapshotItem["type"], string> = {
	bash: "Bash job",
	task: "Task",
	certificate: "Certificate observation",
	terminal: "Terminal",
	telemetry: "Telemetry watch",
};

export function jobSchedule(progress: AsyncJobProgress | undefined, now: number): string | undefined {
	if (!progress) return;
	const time = (at: number) =>
		new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
	if (progress.nextCheckAt !== undefined && progress.nextCheckAt > now)
		return `next check ${time(progress.nextCheckAt)}`;
	if (progress.deadlineAt !== undefined && progress.deadlineAt > now)
		return `budget ends ${time(progress.deadlineAt)}`;
}

export function backgroundJobsLine(jobs: AsyncJobSnapshotItem[], width: number, now = Date.now()): string {
	if (!jobs.length || width <= 0) return "";
	if (jobs.length > 1) {
		const summary = `${jobs.length} jobs running | /jobs`;
		return visibleWidth(summary) <= width
			? summary
			: truncateToWidth(`${jobs.length} jobs | /jobs`, width, Ellipsis.Ascii);
	}
	const job = jobs[0];
	const state = job.progress?.state ?? "running";
	const label = `${jobKind[job.type]} ${state}`;
	const detail = jobSchedule(job.progress, now);
	const summary = detail ? `${label} | ${detail}` : label;
	return visibleWidth(summary) <= width ? summary : truncateToWidth(label, width, Ellipsis.Ascii);
}
