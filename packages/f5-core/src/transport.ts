import {
	type HttpTransport,
	type HttpTransportRequest,
	type HttpTransportResponse,
	mutationHttpResponse,
} from "@f5-sales-demo/pi-resource-management";

/** Every HTTP request gets one attempt. A mutation failure must be reconciled, never replayed. */
export class SingleAttemptTransport implements HttpTransport {
	constructor(
		private readonly token: string,
		private readonly signal?: AbortSignal,
		private readonly assertRequestUrl?: (url: string) => void,
		private readonly timeoutSignal = () => AbortSignal.timeout(30_000),
	) {}
	async request(request: HttpTransportRequest): Promise<HttpTransportResponse> {
		const signal = AbortSignal.any([
			this.timeoutSignal(),
			...[this.signal, request.signal].filter(signal => signal !== undefined),
		]);
		signal.throwIfAborted();
		this.assertRequestUrl?.(request.url);
		const headers = new Headers(request.headers);
		headers.set("Authorization", `APIToken ${this.token}`);
		headers.set("Accept", "application/json");
		const requestId = headers.get("X-Request-ID") ?? crypto.randomUUID();
		headers.set("X-Request-ID", requestId);
		if (request.body) headers.set("Content-Type", "application/json");
		const response = await fetch(request.url, {
			method: request.method,
			redirect: "manual",
			signal,
			headers,
			body: request.body ? JSON.stringify(request.body) : undefined,
		});
		if (response.status === 401 || response.status === 403) {
			await response.body?.cancel();
			return { httpStatus: response.status, body: {}, requestId };
		}
		return mutationHttpResponse(response, requestId);
	}
}
