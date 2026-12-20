// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Runtime Egress_Guard (Req 7.1, 7.2).
 *
 * Every outbound HTTP call the runtime makes must go through
 * {@link RuntimeEgress.fetch} (exposed at call sites as `ctx.egress.fetch`).
 * The guard:
 *
 * - refuses non-http(s) schemes, URL credentials, cloud-metadata hostnames and
 *   `localhost`/`.localhost` (unless the exact host is allow-listed, see below);
 * - resolves the destination itself and blocks private, loopback, link-local,
 *   CGNAT and metadata addresses via the shared `@atf/security-kit` catalog
 *   (fail-closed on resolution failure);
 * - pins the validated address to the socket via a connect-time `lookup` hook,
 *   closing the validate-then-connect TOCTOU window (DNS rebinding);
 * - re-validates every redirect hop before re-issuing the request
 *   (Redirect-Revalidierung, Req 7.2);
 * - enforces a maximum response body size (size limit, Req 7.2);
 * - streams the response body (no buffering) so SSE/LLM streaming keeps working.
 *
 * A host listed in `EGRESS_ALLOW_PRIVATE_HOSTS` (exact match, split-DNS
 * exceptions) may resolve to RFC1918/ULA addresses — and, when `allowLoopback`
 * is set (development), to loopback. An entry may also be a CIDR range
 * (`10.64.0.0/14`), which opens every address inside it; the range is matched
 * against the resolved address, never against a hostname. Link-local, CGNAT and
 * cloud-metadata ranges (`isAlwaysForbiddenAddress`) stay closed even for
 * allow-listed hosts and ranges.
 *
 * The transport mirrors `apps/gate/src/tools/outbound.ts` (node:http(s) with a
 * pinned `lookup` hook, `Readable.toWeb` streaming body, real `Response`),
 * extended with redirect-following-with-revalidation and the size limit.
 * Request bodies are always buffered before the socket opens: scalar shapes
 * (string/Buffer/Uint8Array/URLSearchParams) are used as they are, and
 * `FormData`/`Blob`/stream bodies — including the multipart body of an image
 * edit call — are serialised through a throwaway `Request`, so a caller can
 * never smuggle bytes past the policy.
 *
 * {@link RuntimeEgress.fetchWithoutKeepAlive} applies the identical policy but
 * opens a fresh socket per request (dedicated `keepAlive: false` agents) —
 * used for LLM provider requests when `LLM_HTTP_KEEP_ALIVE=false`.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import {
	type CidrRange,
	type ClientTlsConnect,
	type ClientTlsOptions,
	isAddressInCidr,
	isAlwaysForbiddenAddress,
	isForbiddenAddress as kitIsForbiddenAddress,
	partitionAllowlistEntries,
	readClientTlsConnect,
} from "@atf/security-kit";

const METADATA_HOSTS = new Set([
	"metadata.google.internal",
	"metadata.google",
	"instance-data.ec2.internal",
	"metadata.azure.internal",
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;

/** Default response body ceiling: 64 MiB. `0` disables the limit. */
export const DEFAULT_EGRESS_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export interface RuntimeEgressOptions {
	/**
	 * Exact hostnames (split-DNS exceptions) permitted to resolve to
	 * RFC1918/ULA — and, with `allowLoopback`, loopback — addresses. An entry
	 * written as a CIDR range (`10.64.0.0/14`, `fd00::/8`) instead permits any
	 * address inside that range, matched on the resolved address rather than on
	 * the hostname.
	 */
	allowedPrivateHosts?: readonly string[];
	/** Optional destination allow-list; empty means "any public host". */
	allowedHosts?: readonly string[];
	/** Maximum response body size in bytes; `0` disables the limit. */
	maxResponseBytes?: number;
	/**
	 * Default request timeout in ms applied when the caller supplies no signal.
	 * `0` (default) disables it — long-lived streaming calls keep their own
	 * caller-provided signals.
	 */
	timeoutMs?: number;
	/**
	 * Allow allow-listed hosts to resolve to loopback (127.0.0.0/8, ::1).
	 * Enabled for non-production `APP_ENV` by the composition root.
	 */
	allowLoopback?: boolean;
	/** Default redirect policy when the caller does not set `init.redirect`. */
	redirect?: "follow" | "manual" | "error";
	/**
	 * Client TLS for outbound HTTPS (ADR 0070): a client
	 * certificate (typically a workload-identity SVID) presented to every
	 * server that requests one, and/or an additional private CA to trust.
	 * The platform root certificates stay trusted alongside `caCertFile`;
	 * verification is never disabled. Read once at construction — an
	 * unreadable file fails startup, not the first request.
	 */
	clientTls?: ClientTlsOptions | null;
}

/** A destination that passed the policy, for protocols other than HTTP. */
export interface EgressTarget {
	/** The checked address. Connect to this, never to the name again. */
	address: string;
	/** Client certificate and private CA of the runtime, for `tls.connect`. */
	tls: ClientTlsConnect;
}

export interface RuntimeEgress {
	/** Guarded `fetch` — drop-in replacement for the global. */
	readonly fetch: typeof fetch;
	/**
	 * Same guard as {@link fetch}, but every request opens a fresh connection
	 * (no socket reuse from a keep-alive pool).
	 */
	readonly fetchWithoutKeepAlive: typeof fetch;
	/** Synchronous URL validation (scheme/credentials/allow-list/metadata). */
	readonly checkUrl: (urlString: string) => string | null;
	/** Applies the same policy to a host a caller opens its own socket to (SMTP). */
	readonly resolveTarget: (hostname: string) => Promise<EgressTarget>;
}

/**
 * Synchronous URL/protocol/allow-list validation. Address checks happen at
 * connect time inside the pinned `lookup` hook.
 */
function checkUrl(
	urlString: string,
	allowedHosts: readonly string[],
): string | null {
	let url: URL;
	try {
		url = new URL(urlString);
	} catch {
		return `invalid outbound URL: ${urlString}`;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return `outbound protocol not allowed: ${url.protocol}`;
	}
	if (url.username || url.password)
		return "outbound URL credentials are not allowed";

	const host = normalizeHost(url.hostname);
	if (allowedHosts.length > 0) {
		const allowed = allowedHosts.some((entry) => {
			const candidate = entry.trim().toLowerCase().replace(/\.$/, "");
			if (!candidate) return false;
			return candidate.startsWith(".")
				? host === candidate.slice(1) || host.endsWith(candidate)
				: host === candidate;
		});
		if (!allowed) return `outbound host not allowed: ${host}`;
	}
	return null;
}

/** Create a guarded fetch with the given policy. Pure — no global state. */
export function createRuntimeEgress(
	options: RuntimeEgressOptions = {},
): RuntimeEgress {
	const partition = partitionAllowlistEntries(
		(options.allowedPrivateHosts ?? []).map((entry) => entry.trim()),
	);
	for (const invalid of partition.invalid) {
		// Fail visibly, not silently: a malformed range means the operator's
		// intended grant is absent, so calls to that target will be denied.
		console.warn(
			`[egress] ignoring malformed EGRESS_ALLOW_PRIVATE_HOSTS CIDR entry: ${invalid}`,
		);
	}
	const allowedPrivateHosts = partition.hosts
		.map((entry) => normalizeHost(entry))
		.filter((entry) => entry.length > 0);
	const allowedPrivateCidrs: readonly CidrRange[] = partition.cidrs;
	const allowedHosts = options.allowedHosts ?? [];
	const maxBytes =
		options.maxResponseBytes ?? DEFAULT_EGRESS_MAX_RESPONSE_BYTES;
	const timeoutMs = options.timeoutMs ?? 0;
	const allowLoopback = options.allowLoopback ?? false;
	const defaultRedirect = options.redirect ?? "follow";
	// Client TLS (ADR 0070): read once so a missing file fails at
	// startup (composition root) instead of on the first outbound request.
	const clientConnect: ClientTlsConnect | undefined = readClientTlsConnect(
		options.clientTls,
	);

	const validate = (url: URL): string | null => {
		const blocked = checkUrl(url.toString(), allowedHosts);
		if (blocked) return blocked;
		const host = normalizeHost(url.hostname);
		if (
			!isExactHostAllowed(host, allowedPrivateHosts) &&
			(METADATA_HOSTS.has(host) ||
				host === "localhost" ||
				host.endsWith(".localhost"))
		) {
			return `outbound host not allowed: ${host}`;
		}
		// IP literals must be checked eagerly: some runtimes (Bun) bypass the
		// connect-time `lookup` hook for literal addresses, so the hook alone
		// would not guard them.
		if (
			isIP(host) &&
			addressBlocked(host, privateAllowedFor(host), allowLoopback)
		) {
			return `outbound address not allowed: ${host}`;
		}
		return null;
	};

	// A literal-IP target is permitted by a CIDR entry that contains it; a named
	// host only by its exact entry (its addresses are checked after resolution).
	const privateAllowedFor = (host: string): boolean =>
		isExactHostAllowed(host, allowedPrivateHosts) ||
		(isIP(host) !== 0 &&
			allowedPrivateCidrs.some((range) => isAddressInCidr(host, range)));

	/** Whether a resolved address falls inside a configured CIDR entry. */
	const cidrAllowsAddress = (address: string): boolean =>
		allowedPrivateCidrs.some((range) => isAddressInCidr(address, range));

	/** Resolves a host; throws unless every address it has is allowed. */
	const resolveAllowed = async (
		host: string,
	): Promise<{ address: string; family: 4 | 6 }[]> => {
		const privateAllowed = privateAllowedFor(host);
		if (isIP(host)) {
			if (addressBlocked(host, privateAllowed, allowLoopback)) {
				throw new Error(`outbound address not allowed: ${host}`);
			}
			return [{ address: host, family: isIP(host) as 4 | 6 }];
		}
		const addresses = await dnsLookup(host, { all: true, verbatim: true });
		if (addresses.length === 0) {
			throw new Error(`outbound host did not resolve: ${host}`);
		}
		const forbidden = addresses.find(({ address }) =>
			addressBlocked(
				address,
				privateAllowed || cidrAllowsAddress(address),
				allowLoopback,
			),
		);
		if (forbidden) {
			throw new Error(`outbound address not allowed: ${forbidden.address}`);
		}
		return addresses.map((entry) => ({
			address: entry.address,
			family: entry.family as 4 | 6,
		}));
	};

	const resolveTarget = async (hostname: string): Promise<EgressTarget> => {
		const url = new URL(`https://${hostname}`);
		const blocked = validate(url);
		if (blocked) throw new Error(blocked);
		const [selected] = await resolveAllowed(normalizeHost(url.hostname));
		return { address: selected.address, tls: clientConnect ?? {} };
	};

	// Created once per egress instance on first use; only requests that opt out
	// of keep-alive use them. Keep-alive requests pass no agent (global
	// default) — unless client TLS is configured, in which case they need a
	// dedicated keep-alive agent carrying the client certificate
	// (ADR 0070). `{ ...undefined }` spreads to nothing, so without
	// client TLS the agents stay exactly as before.
	let noKeepAliveAgents: { http: HttpAgent; https: HttpsAgent } | undefined;
	const noKeepAliveAgent = (protocol: string): HttpAgent | HttpsAgent => {
		noKeepAliveAgents ??= {
			http: new HttpAgent({ keepAlive: false }),
			https: new HttpsAgent({ keepAlive: false, ...clientConnect }),
		};
		return protocol === "https:"
			? noKeepAliveAgents.https
			: noKeepAliveAgents.http;
	};
	let keepAliveHttpsAgent: HttpsAgent | undefined;
	/** The agent for one request, or `undefined` for the global default. */
	const agentFor = (
		protocol: string,
		keepAlive: boolean,
	): HttpAgent | HttpsAgent | undefined => {
		if (!keepAlive) return noKeepAliveAgent(protocol);
		if (protocol !== "https:" || clientConnect === undefined) return undefined;
		keepAliveHttpsAgent ??= new HttpsAgent({
			keepAlive: true,
			...clientConnect,
		});
		return keepAliveHttpsAgent;
	};

	const singleRequest = (
		url: URL,
		method: string,
		headers: Headers,
		body: Buffer | string | undefined,
		signal: AbortSignal | undefined,
		keepAlive: boolean,
	): Promise<Response> =>
		new Promise<Response>((resolve, reject) => {
			const host = normalizeHost(url.hostname);
			const requestHeaders: Record<string, string> = {};
			headers.forEach((value, key) => {
				requestHeaders[key] = value;
			});
			// The body is always buffered here, so declare its length like `fetch`
			// does. Without it node:http falls back to chunked transfer encoding,
			// which servers that only honour Content-Length (Python's http.server,
			// some local model gateways) read as an empty request body.
			if (
				body !== undefined &&
				requestHeaders["content-length"] === undefined
			) {
				requestHeaders["content-length"] = String(Buffer.byteLength(body));
			}

			const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
				url,
				{
					method,
					headers: requestHeaders,
					signal,
					// `undefined` keeps the global default agent (plain keep-alive).
					agent: agentFor(url.protocol, keepAlive),
					lookup: async (
						_hostname: string,
						lookupOptions: { all?: boolean },
						callback: (
							err: Error | null,
							address: string | { address: string; family: 4 | 6 }[],
							family?: number,
						) => void,
					) => {
						const returnAll = lookupOptions.all === true;
						try {
							// DNS-Pinning: the socket connects to exactly the address that
							// passed the policy check.
							const addresses = await resolveAllowed(host);
							if (returnAll) callback(null, addresses);
							else callback(null, addresses[0].address, addresses[0].family);
						} catch (cause) {
							const error =
								cause instanceof Error ? cause : new Error(String(cause));
							if (returnAll) callback(error, []);
							else callback(error, "", 0);
						}
					},
				},
				(incoming) => {
					const responseHeaders = new Headers();
					for (const [key, value] of Object.entries(incoming.headers)) {
						if (Array.isArray(value)) {
							for (const item of value) responseHeaders.append(key, item);
						} else if (value !== undefined) {
							responseHeaders.set(key, value);
						}
					}
					const status = incoming.statusCode ?? 500;
					const bodyless =
						REDIRECT_STATUSES.has(status) || [204, 205, 304].includes(status);
					const responseBody = bodyless
						? null
						: (Readable.toWeb(incoming) as unknown as ReadableStream);
					if (bodyless) incoming.resume();
					resolve(
						new Response(responseBody, {
							status,
							statusText: incoming.statusMessage,
							headers: responseHeaders,
						}),
					);
				},
			);
			request.once("error", reject);
			if (body !== undefined) request.write(body);
			request.end();
		});

	const makeGuardedFetch =
		(keepAlive: boolean) =>
		async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			let url = new URL(
				typeof input === "string" || input instanceof URL
					? input.toString()
					: input.url,
			);
			let method =
				init?.method ??
				(typeof input === "string" || input instanceof URL
					? "GET"
					: input.method);
			const headers = new Headers(
				typeof input === "string" || input instanceof URL
					? undefined
					: input.headers,
			);
			new Headers(init?.headers).forEach((value, key) => {
				headers.set(key, value);
			});

			// Policy first, body second: a request that is rejected must never consume
			// (and thereby exhaust) a one-shot body such as a ReadableStream. The hop
			// loop re-validates, which is cheap and keeps redirect handling intact.
			const blockedBeforeBody = validate(url);
			if (blockedBeforeBody) throw new Error(blockedBeforeBody);

			// The body is normalised before the first hop (and therefore before any
			// socket is opened), so a redirect re-sends the very same bytes.
			const requestInput =
				typeof input === "string" || input instanceof URL ? undefined : input;
			const normalized = await normalizeRequestBody(
				init?.body ?? requestInput?.body ?? null,
				requestInput,
			);
			let body = normalized.bytes;
			// A multipart body carries its boundary inside the content type, which the
			// caller cannot know — `fetch` derives it from the FormData. Use the derived
			// value only when the caller declared no content type of its own.
			if (
				normalized.contentType !== undefined &&
				!headers.has("content-type")
			) {
				headers.set("content-type", normalized.contentType);
			}

			const redirectMode = init?.redirect ?? defaultRedirect;
			const signal =
				init?.signal ??
				(timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined);

			for (let hop = 0; ; hop += 1) {
				const blocked = validate(url);
				if (blocked) throw new Error(blocked);
				const response = await singleRequest(
					url,
					method,
					headers,
					body,
					signal,
					keepAlive,
				);
				const location = response.headers.get("location");
				if (!REDIRECT_STATUSES.has(response.status) || location === null) {
					return limitResponseSize(response, maxBytes);
				}
				if (redirectMode === "error") {
					void response.body?.cancel();
					throw new Error("outbound redirects are disabled");
				}
				if (redirectMode === "manual") {
					return limitResponseSize(response, maxBytes);
				}
				if (hop >= MAX_REDIRECT_HOPS) {
					void response.body?.cancel();
					throw new Error("outbound redirect limit exceeded");
				}
				void response.body?.cancel();
				// Redirect-Revalidierung (Req 7.2): the next hop is validated — scheme,
				// allow-list, metadata hosts and addresses — before the request is re-issued.
				url = new URL(location, url);
				if (
					response.status === 303 ||
					((response.status === 301 || response.status === 302) &&
						method === "POST")
				) {
					method = "GET";
					body = undefined;
					headers.delete("content-length");
					headers.delete("content-type");
				}
			}
		};

	return {
		fetch: makeGuardedFetch(true) as typeof fetch,
		fetchWithoutKeepAlive: makeGuardedFetch(false) as typeof fetch,
		checkUrl: (urlString: string) => checkUrl(urlString, allowedHosts),
		resolveTarget,
	};
}

/**
 * Serialise a request body into the bytes to write to the socket, plus the
 * content type the platform derived for it (if any).
 *
 * The transport writes a buffered body, so every shape `fetch` accepts has to be
 * flattened first. `FormData` (the multipart body of an OpenAI
 * `POST /images/edits` call) and `Blob` are serialised through a throwaway
 * `Request`: the body is only ever read from the in-memory parts, never sent,
 * which also yields the `multipart/form-data; boundary=…` content type the
 * server needs — a caller cannot supply that boundary itself. A `ReadableStream`
 * body is drained here for the same reason. Buffering happens before the socket
 * is opened, so no byte leaves the process during normalisation and the SSRF
 * policy is unaffected.
 *
 * Async because reading a `FormData`/`Blob`/stream body is async; the caller
 * normalises once, before the first hop, so a redirect re-sends identical bytes.
 */
async function normalizeRequestBody(
	body: BodyInit | null | undefined,
	requestInput?: Request,
): Promise<NormalizedBody> {
	if (body === undefined || body === null) {
		// A Request input may still carry a body we have to drain before writing.
		if (requestInput !== undefined && requestInput.body !== null) {
			return { bytes: await bufferViaRequest(requestInput) };
		}
		return {};
	}
	if (typeof body === "string") return { bytes: body };
	if (body instanceof URLSearchParams) return { bytes: body.toString() };
	if (Buffer.isBuffer(body)) return { bytes: body };
	if (body instanceof Uint8Array) return { bytes: Buffer.from(body) };
	if (body instanceof ArrayBuffer) return { bytes: Buffer.from(body) };
	// FormData, Blob, ReadableStream and any other web body shape: let the
	// platform serialise it once, then take the bytes and its content type out.
	if (
		body instanceof FormData ||
		body instanceof Blob ||
		body instanceof ReadableStream
	) {
		const request = new Request("http://127.0.0.1/", { method: "POST", body });
		// Read the derived content type BEFORE consuming the body: a runtime drops
		// the generated `multipart/form-data; boundary=…` header once the body has
		// been read, and the boundary is exactly what the server needs.
		const contentType = request.headers.get("content-type") ?? undefined;
		return { bytes: await bufferViaRequest(request), contentType };
	}
	throw new Error("egress transport only accepts buffered request bodies");
}

interface NormalizedBody {
	/** The bytes to write, or `undefined` for a bodyless request. */
	bytes?: Buffer | string;
	/**
	 * Content type derived while serialising, used only when the caller declared
	 * none. `undefined` for bodies whose type the caller must supply (a string or
	 * `URLSearchParams` keeps `fetch` semantics: no content type is invented).
	 */
	contentType?: string;
}

/** Read a `Request` body to completion without opening a connection. */
async function bufferViaRequest(request: Request): Promise<Buffer> {
	return Buffer.from(await request.arrayBuffer());
}

/** Enforce the response size limit on the (streaming) body. */
function limitResponseSize(response: Response, maxBytes: number): Response {
	if (maxBytes <= 0 || response.body === null) return response;
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) {
		void response.body.cancel();
		throw new Error(
			`outbound response exceeds the ${maxBytes} byte egress limit`,
		);
	}
	const reader = response.body.getReader();
	let total = 0;
	const limited = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await reader.read();
			if (done) {
				controller.close();
				return;
			}
			total += value.byteLength;
			if (total > maxBytes) {
				void reader.cancel();
				controller.error(
					new Error(
						`outbound response exceeds the ${maxBytes} byte egress limit`,
					),
				);
				return;
			}
			controller.enqueue(value);
		},
		cancel(reason) {
			void reader.cancel(reason);
		},
	});
	return new Response(limited, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

function normalizeHost(host: string): string {
	return host
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
}

function isExactHostAllowed(
	host: string,
	allowedHosts: readonly string[],
): boolean {
	return allowedHosts.some((entry) => entry === host);
}

/**
 * Combined check: an address is blocked when the shared Security_Kit catalog
 * forbids it, unless a configured split-DNS exception opens exactly this host
 * AND the address is a plain RFC1918/ULA (plus loopback in development)
 * target. Link-local, CGNAT and cloud metadata ranges
 * (`isAlwaysForbiddenAddress`) stay closed even under the exception.
 */
function addressBlocked(
	address: string,
	privateAllowed: boolean,
	allowLoopback: boolean,
): boolean {
	if (!kitIsForbiddenAddress(address)) return false;
	return !(
		privateAllowed &&
		isAllowedPrivateAddress(address, allowLoopback) &&
		!isAlwaysForbiddenAddress(address)
	);
}

/**
 * Split-DNS exceptions may open RFC1918 IPv4 and unique-local IPv6 — and,
 * in development (`allowLoopback`), loopback. This intentionally widens the
 * gate's stricter rule: the runtime legitimately talks to local sidecars
 * (ollama, OTLP collectors) that operators explicitly allow-list.
 */
function isAllowedPrivateAddress(
	address: string,
	allowLoopback: boolean,
): boolean {
	const normalized = address.toLowerCase().split("%")[0];
	if (normalized.startsWith("::ffff:")) {
		return isAllowedPrivateAddress(normalized.slice(7), allowLoopback);
	}
	if (
		allowLoopback &&
		(normalized === "::1" || normalized.startsWith("127."))
	) {
		return true;
	}
	if (isIP(normalized) === 4) {
		const [a, b] = normalized.split(".").map(Number);
		return (
			a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
		);
	}
	return (
		isIP(normalized) === 6 &&
		(normalized.startsWith("fc") || normalized.startsWith("fd"))
	);
}

// ---------------------------------------------------------------------------
// Process-wide default (configured once by the composition root, index.ts).
// ---------------------------------------------------------------------------

let defaultEgress: RuntimeEgress | undefined;

/** Install the process-wide Egress_Guard built from the loaded AppConfig. */
export function initRuntimeEgress(
	options: RuntimeEgressOptions = {},
): RuntimeEgress {
	defaultEgress = createRuntimeEgress(options);
	return defaultEgress;
}

/** Current default; a fail-closed guard (no private hosts) before init. */
export function getRuntimeEgress(): RuntimeEgress {
	defaultEgress ??= createRuntimeEgress({});
	return defaultEgress;
}

/**
 * The guarded fetch every call site uses by default (`ctx.egress.fetch`).
 * Resolves the current default lazily so construction order does not matter.
 * Typed as `typeof fetch` (which carries static members such as
 * `preconnect`); the guard itself only implements the callable part.
 */
export const egressFetch: typeof fetch = ((
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> => getRuntimeEgress().fetch(input, init)) as typeof fetch;

/**
 * {@link egressFetch} without socket reuse: same policy, fresh connection per
 * request. Used for LLM provider requests when keep-alive is disabled.
 */
export const egressFetchWithoutKeepAlive: typeof fetch = ((
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> =>
	getRuntimeEgress().fetchWithoutKeepAlive(input, init)) as typeof fetch;
