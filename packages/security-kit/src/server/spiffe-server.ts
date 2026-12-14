// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * mTLS listener that reads the peer certificate's SPIFFE identity (ADR 0070 (d)).
 *
 * Node's `https.Server` hands the request handler a socket that exposes the
 * verified peer certificate, so a plain `https` listener can enforce
 * `TLS_ALLOWED_SPIFFE_IDS` directly. Bun's `node:https` server does not — its
 * request socket reports `authorized` but not the certificate itself, so the
 * identity would be unreadable there. This listener terminates TLS with
 * `node:tls` (which *does* expose the peer certificate under both runtimes)
 * and feeds the established socket to an `http.Server` used purely as an HTTP
 * parser facade. The handler therefore sees the real `TLSSocket` and can read
 * its peer certificate on Bun and on Node alike.
 *
 * The facade never binds a port: the terminator owns the listening socket, so
 * `listen`/`close`/`address` operate on the terminator and the graceful-reload
 * swap in `startNodeTlsReload` (close old, rebind new on the same port) works
 * unchanged. Chain verification stays at the TLS level (`rejectUnauthorized`);
 * only the SPIFFE-prefix check happens here, at the HTTP layer, with 401.
 *
 * The allowlist is optional: with a client CA but no allowlist, this listener
 * is still the one that exposes the peer certificate to request handlers under
 * Bun, which sender-constrained transaction tokens (ADR 0070 (c),
 * `cnf.x5t#S256`) need. mTLS listeners therefore use this class whether or not
 * `TLS_ALLOWED_SPIFFE_IDS` is set; without the allowlist only the 401 check is
 * skipped and the certificate stays readable on `req.socket`.
 */

import { EventEmitter } from "node:events";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as tls from "node:tls";
import type { RequestListener, ServerTlsMaterial } from "./tls-server.ts";
import { peerMatchesSpiffeAllowlist } from "./spiffe.ts";

/**
 * A TLS terminator plus an `http.Server` parser facade that enforces the
 * SPIFFE allowlist on the verified peer certificate before any request
 * reaches the application. To callers it behaves like an `http.Server`:
 * `listen`, `close` and `address` operate on the terminator (which owns the
 * port), the socket-timeout properties configure the facade, and
 * `closeAllConnections` tears down the forwarded sockets the facade tracks.
 */
export class SpiffeMtlsServer extends EventEmitter {
  readonly #facade: http.Server;
  readonly #terminator: tls.Server;

  constructor(
    app: RequestListener,
    material: ServerTlsMaterial,
    allowedSpiffeIds?: readonly string[],
  ) {
    super();
    const enforceAllowlist =
      allowedSpiffeIds !== undefined && allowedSpiffeIds.length > 0;
    // The facade parses HTTP off the terminator's sockets; it never listens.
    this.#facade = http.createServer((req, res) => {
      // Chain trust already succeeded (the terminator rejected unverified
      // peers); this is the identity layer. A peer without a URI SAN matching
      // the allowlist is refused here, at 401, per ADR 0070 (d). The socket
      // is the terminator's TLSSocket (the facade never upgrades on its own);
      // `net.Socket` merely does not declare the peer-certificate methods.
      if (
        enforceAllowlist &&
        !peerMatchesSpiffeAllowlist(
          req.socket as unknown as Parameters<
            typeof peerMatchesSpiffeAllowlist
          >[0],
          allowedSpiffeIds,
        )
      ) {
        res.writeHead(401, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(
          JSON.stringify({
            error: "unauthorized",
            error_description:
              "client certificate SPIFFE identity is not in TLS_ALLOWED_SPIFFE_IDS",
          }),
        );
        return;
      }
      app(req, res);
    });
    // No request listener on the terminator: it only terminates TLS. The
    // facade parses HTTP from the sockets handed over on `secureConnection`,
    // so the handler sees the verified TLSSocket and its peer certificate —
    // the one arrangement that works under Bun as well as under Node.
    this.#terminator = tls.createServer({
      cert: material.cert,
      key: material.key,
      ca: material.clientCa,
      requestCert: true,
      rejectUnauthorized: true,
    });
    this.#terminator.on("secureConnection", (socket) => {
      this.#facade.emit("connection", socket);
    });
    // Mirror the terminator's lifecycle so callers can await `listening` and
    // catch bind errors exactly as they would on a plain server.
    this.#terminator.on("listening", () => {
      this.emit("listening");
    });
    this.#terminator.on("error", (error: Error) => {
      this.emit("error", error);
    });
  }

  listen(...args: unknown[]): this {
    (this.#terminator.listen as (...a: unknown[]) => unknown)(...args);
    return this;
  }

  close(cb?: (error?: Error) => void): this {
    // The terminator holds the listening socket; closing it releases the port
    // immediately so a reload can rebind. The facade never listened, so it is
    // not closed here — its connections finish (or are destroyed by
    // `closeAllConnections`) together with the terminator's sockets.
    this.#terminator.close(cb);
    return this;
  }

  address(): AddressInfo | string | null {
    return this.#terminator.address() as AddressInfo | string | null;
  }

  get listening(): boolean {
    return this.#terminator.listening;
  }

  closeAllConnections(): void {
    // The facade tracks the forwarded sockets; destroying them there is what
    // actually tears the TLS connections down.
    this.#facade.closeAllConnections();
  }

  closeIdleConnections(): void {
    this.#facade.closeIdleConnections();
  }

  get requestTimeout(): number {
    return this.#facade.requestTimeout;
  }
  set requestTimeout(value: number) {
    this.#facade.requestTimeout = value;
  }
  get headersTimeout(): number {
    return this.#facade.headersTimeout;
  }
  set headersTimeout(value: number) {
    this.#facade.headersTimeout = value;
  }
  get keepAliveTimeout(): number {
    return this.#facade.keepAliveTimeout;
  }
  set keepAliveTimeout(value: number) {
    this.#facade.keepAliveTimeout = value;
  }
  get timeout(): number {
    return this.#facade.timeout;
  }
  set timeout(value: number) {
    this.#facade.timeout = value;
  }
}

/**
 * The listener shape the services and the reload machinery rely on: a plain
 * `http.Server`, an `https.Server`, or a {@link SpiffeMtlsServer}. All three
 * expose `listen`/`close`/`address`, the socket-timeout properties, the
 * `listening`/`error` events and `closeAllConnections` — this interface names
 * exactly that shared surface (the concrete classes stay assignable to it).
 * A union of the three classes would not work here: their event-method
 * overloads are not mutually callable through a union.
 */
export interface TlsListenerHandle extends EventEmitter {
  listen(port: number, listeningListener?: () => void): void;
  listen(
    port: number,
    host: string | undefined,
    listeningListener?: () => void,
  ): void;
  close(cb?: (error?: Error) => void): void;
  address(): AddressInfo | string | null;
  readonly listening: boolean;
  closeAllConnections(): void;
  closeIdleConnections(): void;
  requestTimeout: number;
  headersTimeout: number;
  keepAliveTimeout: number;
  timeout: number;
}
