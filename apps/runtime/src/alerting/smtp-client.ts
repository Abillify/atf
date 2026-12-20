// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Minimal SMTP submission client for the e-mail alert sink.
 *
 * Covers what sending one plain-text mail to a relay needs (RFC 5321, 3207,
 * 4954) and nothing else: no attachments, no HTML, no pooling.
 *
 * - The destination passes the egress guard, and the socket connects to the
 *   checked address.
 * - `smtps://` is TLS from the start, `smtp://` upgrades with STARTTLS. The
 *   certificate is always verified. Without TLS nothing is sent unless the sink
 *   sets `allowPlaintext`, and a login is never sent without TLS.
 * - The body is base64, so it cannot contain an SMTP end-of-data line.
 * - Errors carry the server's answer, never the login.
 */

import { randomUUID } from "node:crypto";
import * as net from "node:net";
import * as tls from "node:tls";
import { type EgressTarget, getRuntimeEgress } from "../security/egress.js";
import type { EmailAlertSinkConfig } from "./alert-types.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_REPLY_BYTES = 64 * 1024;

export interface MailMessage {
  from: string;
  to: readonly string[];
  subject: string;
  text: string;
}

/** The server refused for good (5xx), or the setup is unsafe: do not retry. */
export class PermanentSmtpError extends Error {
  override name = "PermanentSmtpError";
}

export interface SendMailOptions {
  timeoutMs?: number;
  resolveTarget?: (hostname: string) => Promise<EgressTarget>;
}

interface Reply {
  code: number;
  lines: string[];
}

const base64 = (value: string): string => Buffer.from(value, "utf8").toString("base64");

/** RFC 2047 encoded words of at most 75 characters; plain ASCII stays as it is. */
function encodeHeader(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters must not reach a header
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, " ");
  if (/^[\x20-\x7e]{0,900}$/.test(clean)) return clean;
  const words: string[] = [];
  let chunk = "";
  for (const char of clean) {
    if (Buffer.byteLength(chunk + char) > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk !== "") words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${base64(word)}?=`).join("\r\n ");
}

/** The message with headers, CRLF line ends and a base64 body. */
export function renderMail(message: MailMessage, date: Date): string {
  const body = base64(message.text.replace(/\r?\n/g, "\r\n")).replace(/(.{76})(?=.)/g, "$1\r\n");
  return [
    `From: <${message.from}>`,
    `To: ${message.to.map((address) => `<${address}>`).join(",\r\n ")}`,
    `Subject: ${encodeHeader(message.subject)}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${randomUUID()}@${message.from.slice(message.from.lastIndexOf("@") + 1)}>`,
    "Auto-Submitted: auto-generated",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n");
}

/** One connection: sends a command, reads the (possibly multi-line) reply. */
class SmtpConnection {
  private buffer = "";
  private lines: string[] = [];
  private replies: Reply[] = [];
  private waiting: { resolve: (r: Reply) => void; reject: (e: Error) => void } | undefined;
  private failure: Error | undefined;

  constructor(private socket: net.Socket) {
    this.attach(socket);
  }

  private readonly onData = (chunk: Buffer): void => {
    this.buffer += chunk.toString("utf8");
    if (this.buffer.length > MAX_REPLY_BYTES) {
      this.fail(new Error("SMTP reply too long"));
      return;
    }
    for (let end = this.buffer.indexOf("\n"); end >= 0; end = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, end).replace(/\r$/, "");
      this.buffer = this.buffer.slice(end + 1);
      const match = /^(\d{3})([ -]?)(.*)$/.exec(line);
      if (match === null) {
        this.fail(new Error("invalid SMTP reply"));
        return;
      }
      this.lines.push(match[3] as string);
      if (match[2] === "-") continue;
      const reply = { code: Number(match[1]), lines: this.lines };
      this.lines = [];
      const waiting = this.waiting;
      this.waiting = undefined;
      if (waiting !== undefined) waiting.resolve(reply);
      else this.replies.push(reply);
    }
  };
  private readonly onError = (error: Error): void => this.fail(error);
  private readonly onClose = (): void => this.fail(new Error("SMTP connection closed"));

  private attach(socket: net.Socket): void {
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  fail(error: Error): void {
    this.failure ??= error;
    const waiting = this.waiting;
    this.waiting = undefined;
    waiting?.reject(this.failure);
    this.socket.destroy();
  }

  private read(): Promise<Reply> {
    const queued = this.replies.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.failure !== undefined) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }

  /** Reads one reply and checks its code. `step` names it in errors. */
  async expect(step: string, code: number): Promise<Reply> {
    const reply = await this.read();
    if (reply.code === code) return reply;
    const text = `SMTP ${step} failed: ${reply.code} ${reply.lines.join(" ").slice(0, 200)}`;
    throw reply.code >= 500 ? new PermanentSmtpError(text) : new Error(text);
  }

  command(line: string, step: string, code = 250): Promise<Reply> {
    this.socket.write(`${line}\r\n`);
    return this.expect(step, code);
  }

  /** Replaces the plain socket with TLS after the server agreed to STARTTLS. */
  async upgrade(options: tls.ConnectionOptions): Promise<void> {
    // Anything already received was sent in the clear and must not be read as
    // an answer inside the TLS session (STARTTLS response injection).
    if (this.buffer !== "" || this.lines.length > 0 || this.replies.length > 0) {
      throw new PermanentSmtpError("SMTP server sent data before the TLS handshake");
    }
    const plain = this.socket;
    plain.off("data", this.onData);
    plain.off("close", this.onClose);
    const secure = tls.connect({ ...options, socket: plain });
    this.socket = secure;
    await new Promise<void>((resolve, reject) => {
      this.waiting = { resolve: () => reject(new Error("unexpected SMTP data")), reject };
      this.attach(secure);
      secure.once("secureConnect", () => {
        this.waiting = undefined;
        resolve();
      });
    });
  }

  close(): void {
    this.socket.off("close", this.onClose);
    this.socket.end("QUIT\r\n");
    this.socket.destroySoon();
  }
}

const capabilities = (reply: Reply): string[] =>
  reply.lines.slice(1).map((line) => line.trim().toUpperCase());

async function authenticate(
  smtp: SmtpConnection,
  features: readonly string[],
  user: string,
  password: string,
): Promise<void> {
  const mechanisms = features.find((line) => line.startsWith("AUTH "))?.split(/\s+/) ?? [];
  if (mechanisms.includes("PLAIN")) {
    await smtp.command(`AUTH PLAIN ${base64(`\0${user}\0${password}`)}`, "login", 235);
  } else if (mechanisms.includes("LOGIN")) {
    await smtp.command("AUTH LOGIN", "login", 334);
    await smtp.command(base64(user), "login", 334);
    await smtp.command(base64(password), "login", 235);
  } else {
    throw new PermanentSmtpError("SMTP server offers neither AUTH PLAIN nor AUTH LOGIN");
  }
}

/** Sends one mail. Rejects when no recipient got it; otherwise counts the refused ones. */
export async function sendMail(
  sink: Pick<EmailAlertSinkConfig, "url" | "allowPlaintext">,
  message: MailMessage,
  options: SendMailOptions = {},
): Promise<{ rejected: number }> {
  const url = new URL(sink.url);
  const implicitTls = url.protocol === "smtps:";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port !== "" ? Number(url.port) : implicitTls ? 465 : 587;
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);

  const resolveTarget =
    options.resolveTarget ?? ((name: string) => getRuntimeEgress().resolveTarget(name));
  const target = await resolveTarget(url.hostname);
  const tlsOptions: tls.ConnectionOptions = {
    ...target.tls,
    rejectUnauthorized: true,
    // The certificate is checked against the name, not the pinned address.
    // An address is not a valid SNI value.
    ...(net.isIP(host) !== 0 ? { host } : { servername: host }),
  };

  const smtp = new SmtpConnection(
    implicitTls
      ? tls.connect({ ...tlsOptions, host: target.address, port })
      : net.connect({ host: target.address, port }),
  );
  const timer = setTimeout(
    () => smtp.fail(new Error("SMTP timeout")),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  try {
    const hello = `EHLO ${message.from.slice(message.from.lastIndexOf("@") + 1)}`;
    await smtp.expect("greeting", 220);
    let features = capabilities(await smtp.command(hello, "EHLO"));
    if (!implicitTls) {
      if (features.includes("STARTTLS")) {
        await smtp.command("STARTTLS", "STARTTLS", 220);
        await smtp.upgrade(tlsOptions);
        features = capabilities(await smtp.command(hello, "EHLO"));
      } else if (sink.allowPlaintext !== true || user !== "") {
        throw new PermanentSmtpError("SMTP server offers no STARTTLS; nothing was sent");
      }
    }
    if (user !== "") await authenticate(smtp, features, user, password);
    await smtp.command(`MAIL FROM:<${message.from}>`, "MAIL FROM");
    let rejected = 0;
    for (const address of message.to) {
      try {
        await smtp.command(`RCPT TO:<${address}>`, "RCPT TO");
      } catch (error) {
        // One stale address must not cost the others the mail.
        rejected += 1;
        if (rejected === message.to.length) throw error;
      }
    }
    await smtp.command("DATA", "DATA", 354);
    await smtp.command(`${renderMail(message, new Date())}\r\n.`, "message");
    smtp.close();
    return { rejected };
  } catch (error) {
    smtp.fail(error instanceof Error ? error : new Error(String(error)));
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
