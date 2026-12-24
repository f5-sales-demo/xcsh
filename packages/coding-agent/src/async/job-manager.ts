import { logger } from "@f5-sales-demo/pi-utils";

const DELIVERY_RETRY_BASE_MS = 500;
const DELIVERY_RETRY_MAX_MS = 30_000;
const DELIVERY_RETRY_JITTER_MS = 200;
const DEFAULT_RETENTION_MS = 5 * 60 * 1000;
const DEFAULT_MAX_RUNNING_JOBS = 15;

export interface AsyncJobProgress {
	state: string;
	lastObservation?: string;
	nextCheckAt?: number;
	deadlineAt?: number;
}

export interface AsyncJob {
	id: string;
	type: "bash" | "task" | "certificate" | "terminal" | "telemetry";
	status: "running" | "completed" | "failed" | "cancelled";
	startTime: number;
	ownerId?: string;
	label: string;
	/** Private scope check. Never serialize this closure or its captured state. */
	isCurrent?: () => boolean;
	progress?: AsyncJobProgress;
	settledAt?: number;
	abortController: AbortController;
	promise: Promise<void>;
	resultText?: string;
	/** Latest structured executor facts, retained for the durable completion message. */
	resultDetails?: Record<string, unknown>;
	errorText?: string;
}

export interface AsyncJobManagerOptions {
	onJobComplete: (jobId: string, text: string, job?: AsyncJob) => void | Promise<void>;
	getOwnerId?: () => string | undefined;
	onJobCancelled?: (job: AsyncJob) => void | Promise<void>;
	onJobChanged?: (job: AsyncJob) => void;
	onJobProgress?: (jobId: string, details?: Record<string, unknown>) => void | Promise<void>;
	maxRunningJobs?: number;
	retentionMs?: number;
}

interface AsyncJobDelivery {
	channel: "transcript" | "followUp";
	jobId: string;
	job: AsyncJob;
	cancelled: boolean;
	text: string;
	attempt: number;
	nextAttemptAt: number;
	lastError?: string;
}

export interface AsyncJobDeliveryState {
	queued: number;
	delivering: boolean;
	nextRetryAt?: number;
	pendingJobIds: string[];
}

export interface AsyncJobRegisterOptions {
	id?: string;
	isCurrent?: () => boolean;
	progress?: AsyncJobProgress;
	onProgress?: (text: string, details?: Record<string, unknown>) => void | Promise<void>;
}

export class AsyncJobManager {
	readonly #jobs = new Map<string, AsyncJob>();
	readonly #deliveries: AsyncJobDelivery[] = [];
	readonly #suppressedDeliveries = new Set<string>();
	readonly #watchedJobs = new Map<string, number>();
	readonly #acknowledgedOutcomes = new WeakSet<AsyncJob>();
	readonly #evictionTimers = new Map<string, NodeJS.Timeout>();
	readonly #onJobCancelled: AsyncJobManagerOptions["onJobCancelled"];
	readonly #getOwnerId: AsyncJobManagerOptions["getOwnerId"];
	readonly #onJobComplete: AsyncJobManagerOptions["onJobComplete"];
	readonly #onJobProgress: AsyncJobManagerOptions["onJobProgress"];
	readonly #onJobChanged: AsyncJobManagerOptions["onJobChanged"];
	readonly #maxRunningJobs: number;
	readonly #retentionMs: number;
	readonly #deliveryLoops = new Map<AsyncJobDelivery["channel"], Promise<void>>();
	#deliveryWakeup = Promise.withResolvers<void>();
	#disposed = false;

	constructor(options: AsyncJobManagerOptions) {
		this.#onJobComplete = options.onJobComplete;
		this.#onJobCancelled = options.onJobCancelled;
		this.#getOwnerId = options.getOwnerId;
		this.#onJobProgress = options.onJobProgress;
		this.#onJobChanged = options.onJobChanged;
		this.#maxRunningJobs = Math.max(1, Math.floor(options.maxRunningJobs ?? DEFAULT_MAX_RUNNING_JOBS));
		this.#retentionMs = Math.max(0, Math.floor(options.retentionMs ?? DEFAULT_RETENTION_MS));
	}

	register(
		type: AsyncJob["type"],
		label: string,
		run: (ctx: {
			jobId: string;
			signal: AbortSignal;
			reportProgress: (
				text: string,
				details?: Record<string, unknown>,
				progress?: AsyncJobProgress,
			) => Promise<void>;
		}) => Promise<string>,
		options?: AsyncJobRegisterOptions,
	): string {
		if (this.#disposed) {
			throw new Error("Async job manager is disposed");
		}
		const runningCount = Array.from(this.#jobs.values()).filter(job => job.status === "running").length;
		if (runningCount >= this.#maxRunningJobs) {
			throw new Error(
				`Background job limit reached (${this.#maxRunningJobs}). Wait for running jobs to finish or cancel one.`,
			);
		}

		const generatedId =
			type === "terminal" || type === "telemetry" ? `${type}-${crypto.randomUUID().slice(0, 18)}` : undefined;
		const id = this.#resolveJobId(options?.id ?? generatedId);
		this.#suppressedDeliveries.delete(id);
		const abortController = new AbortController();
		const startTime = Date.now();

		const job: AsyncJob = {
			id,
			type,
			status: "running",
			startTime,
			ownerId: this.#getOwnerId?.(),
			label,
			isCurrent: options?.isCurrent,
			progress: options?.progress,
			abortController,
			promise: Promise.resolve(),
		};

		const reportProgress = async (
			text: string,
			details?: Record<string, unknown>,
			progress?: AsyncJobProgress,
		): Promise<void> => {
			if (details) job.resultDetails = details;
			if (progress) job.progress = progress;
			try {
				const notified = this.#onJobProgress?.(id, details);
				if (notified) await notified;
				await options?.onProgress?.(text, details);
			} catch (error) {
				logger.warn("Async job progress callback failed", {
					jobId: id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};
		this.#jobs.set(id, job);
		job.promise = (async () => {
			try {
				job.resultText = await run({ jobId: id, signal: abortController.signal, reportProgress });
				if (job.status !== "cancelled") job.status = "completed";
			} catch (error) {
				job.errorText = error instanceof Error ? error.message : String(error);
				if (job.status !== "cancelled") job.status = "failed";
			}
			job.settledAt = Date.now();
			this.#enqueueDelivery(id, job.resultText ?? job.errorText ?? "", job.status === "cancelled");
			this.#scheduleEviction(id);
			this.#notifyChanged(job);
		})();
		this.#notifyChanged(job);
		return id;
	}

	cancel(id: string, reason?: unknown): boolean {
		const job = this.getJob(id);
		if (!job) return false;
		if (job.status !== "running") return false;
		job.status = "cancelled";
		job.abortController.abort(reason);
		this.#notifyChanged(job);
		return true;
	}

	getJob(id: string): AsyncJob | undefined {
		const job = this.#jobs.get(id);
		return job && this.isAccessible(job) ? job : undefined;
	}

	isAccessible(job: AsyncJob): boolean {
		return job.ownerId === this.#getOwnerId?.() && (job.isCurrent?.() ?? true);
	}

	isOutcomeAcknowledged(job: AsyncJob): boolean {
		return this.#acknowledgedOutcomes.has(job);
	}

	#notifyChanged(job: AsyncJob): void {
		try {
			this.#onJobChanged?.(job);
		} catch (error) {
			logger.warn("Async job state callback failed", { jobId: job.id, error: String(error) });
		}
	}

	getRunningJobs(): AsyncJob[] {
		return this.getAllJobs().filter(job => job.status === "running");
	}

	getRecentJobs(limit = 10): AsyncJob[] {
		return this.getAllJobs()
			.filter(job => job.status !== "running")
			.sort((a, b) => b.startTime - a.startTime)
			.slice(0, limit);
	}

	getAllJobs(): AsyncJob[] {
		return Array.from(this.#jobs.values()).filter(job => this.isAccessible(job));
	}

	getDeliveryState(): AsyncJobDeliveryState {
		const nextRetryAt = this.#deliveries.reduce<number | undefined>((next, delivery) => {
			if (next === undefined) return delivery.nextAttemptAt;
			return Math.min(next, delivery.nextAttemptAt);
		}, undefined);

		return {
			queued: this.#deliveries.length,
			delivering: this.#deliveryLoops.size > 0,
			nextRetryAt,
			pendingJobIds: this.#deliveries.map(delivery => delivery.jobId),
		};
	}

	hasPendingDeliveries(): boolean {
		return this.#deliveries.length > 0;
	}

	watchJobs(jobIds: string[]): number {
		const uniqueJobIds = Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
		for (const jobId of uniqueJobIds) {
			this.#watchedJobs.set(jobId, (this.#watchedJobs.get(jobId) ?? 0) + 1);
		}
		return uniqueJobIds.length;
	}

	unwatchJobs(jobIds: string[]): number {
		const uniqueJobIds = Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
		let removed = 0;
		for (const jobId of uniqueJobIds) {
			const count = this.#watchedJobs.get(jobId);
			if (!count) continue;
			if (count === 1) this.#watchedJobs.delete(jobId);
			else this.#watchedJobs.set(jobId, count - 1);
			removed += 1;
		}
		return removed;
	}

	acknowledgeDeliveries(jobIds: string[]): number {
		const uniqueJobIds = Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
		if (uniqueJobIds.length === 0) return 0;

		for (const jobId of uniqueJobIds) {
			this.#suppressedDeliveries.add(jobId);
			const job = this.#jobs.get(jobId);
			if (job) this.#acknowledgedOutcomes.add(job);
		}

		const before = this.#deliveries.length;
		this.#deliveries.splice(
			0,
			this.#deliveries.length,
			...this.#deliveries.filter(delivery => !this.#skipDelivery(delivery.job, delivery.cancelled)),
		);
		if (before !== this.#deliveries.length) this.#wakeDeliveryLoop();
		return before - this.#deliveries.length;
	}

	cancelAll(): void {
		for (const job of this.#jobs.values()) {
			if (job.status !== "running") continue;
			job.status = "cancelled";
			job.abortController.abort();
			this.#notifyChanged(job);
		}
	}

	async waitForAll(): Promise<void> {
		await Promise.all(Array.from(this.#jobs.values()).map(job => job.promise));
	}

	async drainDeliveries(options?: { timeoutMs?: number }): Promise<boolean> {
		const timeoutMs = options?.timeoutMs;
		const hasDeadline = timeoutMs !== undefined;
		const deadline = hasDeadline ? Date.now() + Math.max(timeoutMs, 0) : Number.POSITIVE_INFINITY;

		while (this.hasPendingDeliveries()) {
			this.#ensureDeliveryLoops();
			const loop = Promise.all(this.#deliveryLoops.values());

			if (!hasDeadline) {
				await loop;
				continue;
			}

			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				return false;
			}

			await Promise.race([loop, Bun.sleep(remainingMs)]);
			if (Date.now() >= deadline && this.hasPendingDeliveries()) {
				return false;
			}
		}

		return true;
	}

	async dispose(options?: { timeoutMs?: number }): Promise<boolean> {
		this.#disposed = true;
		this.#clearEvictionTimers();
		this.cancelAll();
		await this.waitForAll();
		const drained = await this.drainDeliveries({ timeoutMs: options?.timeoutMs ?? 3_000 });
		this.#clearEvictionTimers();
		this.#jobs.clear();
		this.#deliveries.length = 0;
		this.#wakeDeliveryLoop();
		this.#suppressedDeliveries.clear();
		this.#watchedJobs.clear();
		return drained;
	}

	#jobIdInUse(id: string): boolean {
		return this.#jobs.has(id) || this.#deliveries.some(delivery => delivery.jobId === id);
	}

	#resolveJobId(preferredId?: string): string {
		preferredId = preferredId?.trim();
		if (!preferredId) {
			let candidate = 1;
			while (true) {
				const id = `bg_${candidate}`;
				if (!this.#jobIdInUse(id)) {
					return id;
				}
				candidate += 1;
			}
		}

		const base = preferredId.trim();
		if (!this.#jobIdInUse(base)) return base;

		let suffix = 2;
		let candidate = `${base}-${suffix}`;
		while (this.#jobIdInUse(candidate)) {
			suffix += 1;
			candidate = `${base}-${suffix}`;
		}
		return candidate;
	}

	#scheduleEviction(jobId: string): void {
		if (this.#retentionMs <= 0) {
			this.#jobs.delete(jobId);
			this.#suppressedDeliveries.delete(jobId);
			this.#watchedJobs.delete(jobId);
			return;
		}
		const existing = this.#evictionTimers.get(jobId);
		if (existing) {
			clearTimeout(existing);
		}
		const timer = setTimeout(() => {
			this.#evictionTimers.delete(jobId);
			this.#jobs.delete(jobId);
			this.#suppressedDeliveries.delete(jobId);
			this.#watchedJobs.delete(jobId);
		}, this.#retentionMs);
		timer.unref();
		this.#evictionTimers.set(jobId, timer);
	}

	#clearEvictionTimers(): void {
		for (const timer of this.#evictionTimers.values()) {
			clearTimeout(timer);
		}
		this.#evictionTimers.clear();
	}

	isDeliverySuppressed(jobId: string): boolean {
		return this.#suppressedDeliveries.has(jobId) || this.#watchedJobs.has(jobId);
	}

	#skipDelivery(job: AsyncJob, cancelled: boolean): boolean {
		// A tool can consume the result while the user still needs the terminal transcript record.
		return !cancelled && job.type !== "telemetry" && job.type !== "terminal" && this.isDeliverySuppressed(job.id);
	}

	#enqueueDelivery(jobId: string, text: string, cancelled = false): void {
		if (cancelled && !this.#onJobCancelled) return;
		const job = this.#jobs.get(jobId);
		if (!job) return;
		if (this.#skipDelivery(job, cancelled)) {
			return;
		}
		this.#deliveries.push({
			channel: cancelled || job.type === "telemetry" || job.type === "terminal" ? "transcript" : "followUp",
			jobId,
			job,
			cancelled,
			text,
			attempt: 0,
			nextAttemptAt: Date.now(),
		});
		this.#wakeDeliveryLoop();
		this.#ensureDeliveryLoops();
	}

	#wakeDeliveryLoop(): void {
		this.#deliveryWakeup.resolve();
		this.#deliveryWakeup = Promise.withResolvers<void>();
	}

	#ensureDeliveryLoops(): void {
		for (const { channel } of this.#deliveries) {
			if (this.#deliveryLoops.has(channel)) continue;
			// A task or certificate follow-up can run a full model turn. Keep terminal
			// records independent of that turn and preserve the order of follow-ups.
			const loop = Promise.resolve()
				.then(() => this.#runDeliveryLoop(channel))
				.catch(error => {
					logger.error("Async job delivery loop crashed", { channel, error: String(error) });
				})
				.finally(() => {
					this.#deliveryLoops.delete(channel);
					this.#ensureDeliveryLoops();
				});
			this.#deliveryLoops.set(channel, loop);
		}
	}

	#removeDelivery(delivery: AsyncJobDelivery): void {
		const index = this.#deliveries.indexOf(delivery);
		if (index >= 0) this.#deliveries.splice(index, 1);
	}

	async #runDeliveryLoop(channel: AsyncJobDelivery["channel"]): Promise<void> {
		while (true) {
			const delivery = this.#deliveries.reduce<AsyncJobDelivery | undefined>(
				(earliest, candidate) =>
					candidate.channel === channel && (!earliest || candidate.nextAttemptAt < earliest.nextAttemptAt)
						? candidate
						: earliest,
				undefined,
			);
			if (!delivery) return;
			if (this.#skipDelivery(delivery.job, delivery.cancelled)) {
				this.#removeDelivery(delivery);
				continue;
			}
			const waitMs = delivery.nextAttemptAt - Date.now();
			if (waitMs > 0) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([
					this.#deliveryWakeup.promise,
					new Promise<void>(resolve => {
						timer = setTimeout(resolve, waitMs);
					}),
				]).finally(() => clearTimeout(timer));
				continue;
			}
			try {
				if (delivery.cancelled) await this.#onJobCancelled?.(delivery.job);
				else await this.#onJobComplete(delivery.jobId, delivery.text, delivery.job);
				this.#removeDelivery(delivery);
			} catch (error) {
				delivery.attempt += 1;
				delivery.lastError = error instanceof Error ? error.message : String(error);
				delivery.nextAttemptAt = Date.now() + this.#getRetryDelay(delivery.attempt);
				this.#removeDelivery(delivery);
				if (!this.#skipDelivery(delivery.job, delivery.cancelled)) {
					this.#deliveries.push(delivery);
				}
				logger.warn("Async job completion delivery failed", {
					jobId: delivery.jobId,
					attempt: delivery.attempt,
					nextRetryAt: delivery.nextAttemptAt,
					error: delivery.lastError,
				});
			}
		}
	}

	#getRetryDelay(attempt: number): number {
		const exp = Math.min(Math.max(attempt - 1, 0), 8);
		const backoffMs = DELIVERY_RETRY_BASE_MS * 2 ** exp;
		const jitterMs = Math.floor(Math.random() * DELIVERY_RETRY_JITTER_MS);
		return Math.min(DELIVERY_RETRY_MAX_MS, backoffMs + jitterMs);
	}
}
