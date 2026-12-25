import { mapToSupportedLocale, setLocale } from "@f5-sales-demo/pi-utils";
import { MACHINE_PROFILE_FRESH_MS, type MachineProfileService } from "./machine-profile";
import type { PersonProfileService } from "./service";

interface Client {
	allowed(): boolean;
	unavailable(): void;
}

class ProfileCoordinator {
	readonly clients = new Set<Client>();
	#controller?: AbortController;
	#pending?: Promise<void>;
	#timer?: ReturnType<typeof setInterval>;
	constructor(
		private readonly person: PersonProfileService,
		private readonly machine: MachineProfileService,
		private readonly release: () => void,
	) {}
	start(): void {
		if (this.#timer) return;
		void this.refresh();
		this.#timer = setInterval(() => void this.refresh(), 60000);
		this.#timer.unref();
	}
	refresh(): Promise<void> {
		if (![...this.clients].some(client => client.allowed())) {
			this.#controller?.abort();
			return this.#pending ?? Promise.resolve();
		}
		if (this.#pending) return this.#pending;
		const controller = new AbortController();
		this.#controller = controller;
		const allowed = () => [...this.clients].some(client => client.allowed());
		const guard = setInterval(() => {
			if (!allowed()) controller.abort();
		}, 25);
		guard.unref();
		const refreshComputer = async () => {
			const profile = await this.person.get();
			if (profile.configuredSources.includes("system") && allowed())
				await this.machine.refresh(controller.signal, MACHINE_PROFILE_FRESH_MS, allowed);
		};
		const unavailable = () => {
			if (!controller.signal.aborted) for (const client of this.clients) client.unavailable();
		};
		const person = this.person
			.reconcileFromCollectors(controller.signal, 5 * 60000, allowed, true)
			.then(person => {
				if (!person || controller.signal.aborted || process.env.XCSH_LOCALE) return;
				const primary = person.facts.preferredLanguage ?? person.facts.knowsLanguage?.[0];
				const locale = primary ? mapToSupportedLocale(primary) : undefined;
				if (locale) setLocale(locale);
			})
			.catch(unavailable);
		this.#pending = Promise.all([person, refreshComputer().catch(unavailable)])
			.then(() => {})
			.finally(() => {
				clearInterval(guard);
				this.#pending = undefined;
				this.#controller = undefined;
			});
		return this.#pending;
	}
	async detach(client: Client): Promise<void> {
		this.clients.delete(client);
		if (this.clients.size) return;
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#controller?.abort();
		await this.#pending;
		if (!this.clients.size) this.release();
	}
}

const coordinators = new Map<string, ProfileCoordinator>();

/** Session facade over one process-wide coordinator keyed by the canonical profile paths. */
export class ProfileBuilder {
	readonly #client: Client;
	readonly #coordinator: ProfileCoordinator;
	#disposed = false;
	constructor(
		person: PersonProfileService,
		machine: MachineProfileService,
		allowed: () => boolean,
		unavailable: () => void = () => {},
	) {
		const key = `${person.path}\u0000${machine.path}`;
		let coordinator = coordinators.get(key);
		if (!coordinator) {
			coordinator = new ProfileCoordinator(person, machine, () => coordinators.delete(key));
			coordinators.set(key, coordinator);
		}
		this.#coordinator = coordinator;
		this.#client = { allowed: () => !this.#disposed && allowed(), unavailable };
		coordinator.clients.add(this.#client);
	}
	start(): void {
		if (!this.#disposed) this.#coordinator.start();
	}
	refresh(): Promise<void> {
		return this.#disposed ? Promise.resolve() : this.#coordinator.refresh();
	}
	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		await this.#coordinator.detach(this.#client);
	}
}
