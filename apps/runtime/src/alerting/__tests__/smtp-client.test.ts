// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The SMTP client against a scripted server on a real socket: login only over
 * TLS, STARTTLS, certificate verification, recipients, message encoding.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { createRuntimeEgress } from "../../security/egress.js";
import { PermanentSmtpError, renderMail, sendMail, type MailMessage } from "../smtp-client.js";

function certificate(): { dir: string; cert: string; key: string } | undefined {
  const dir = mkdtempSync(join(tmpdir(), "atf-smtp-"));
  try {
    writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:localhost\n");
    const run = (args: string[]) => execFileSync("openssl", args, { stdio: "ignore", cwd: dir });
    run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=test-ca", "-keyout", "ca.key", "-out", "ca.pem"]);
    run(["req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", "s.key", "-out", "s.csr"]);
    run(["x509", "-req", "-in", "s.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-extfile", "ext.cnf", "-out", "s.pem"]);
    return { dir, cert: readFileSync(join(dir, "s.pem"), "utf8"), key: readFileSync(join(dir, "s.key"), "utf8") };
  } catch {
    rmSync(dir, { recursive: true, force: true });
    return undefined;
  }
}
const cert = certificate();
const ca = cert === undefined ? "" : readFileSync(join(cert.dir, "ca.pem"), "utf8");
afterAll(() => {
  if (cert !== undefined) rmSync(cert.dir, { recursive: true, force: true });
});

interface ServerOptions {
  implicitTls?: boolean;
  startTls?: boolean;
  /** Extra bytes sent in the clear together with the STARTTLS answer. */
  inject?: string;
  auth?: string;
  reply?: (command: string) => string | undefined;
}

const servers: net.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function startServer(options: ServerOptions = {}) {
  const commands: { line: string; secure: boolean }[] = [];
  const messages: string[] = [];
  const serve = (socket: net.Socket, secure: boolean): void => {
    let buffer = "";
    let data: string[] | undefined;
    socket.on("error", () => {});
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString("utf8");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data !== undefined) {
          if (line !== ".") {
            data.push(line);
            continue;
          }
          messages.push(data.join("\r\n"));
          data = undefined;
          socket.write("250 queued\r\n");
          continue;
        }
        commands.push({ line, secure });
        const custom = options.reply?.(line);
        if (custom !== undefined) socket.write(`${custom}\r\n`);
        else if (line.startsWith("EHLO")) {
          const features = [
            ...(options.startTls === true && !secure ? ["STARTTLS"] : []),
            ...(options.auth !== undefined && secure ? [`AUTH ${options.auth}`] : []),
          ];
          socket.write(["250-mail.test", ...features.map((f) => `250-${f}`), "250 SIZE 1000000"].join("\r\n") + "\r\n");
        } else if (line === "STARTTLS") {
          socket.off("data", onData);
          socket.write(`220 go\r\n${options.inject ?? ""}`);
          const upgraded = new tls.TLSSocket(socket, { isServer: true, cert: cert?.cert, key: cert?.key });
          serve(upgraded, true);
        } else if (line === "AUTH LOGIN") socket.write("334 VXNlcm5hbWU6\r\n");
        else if (line === Buffer.from("user@x").toString("base64")) socket.write("334 UGFzc3dvcmQ6\r\n");
        else if (line.startsWith("AUTH PLAIN") || line === Buffer.from("p:w").toString("base64")) socket.write("235 ok\r\n");
        else if (line === "DATA") {
          data = [];
          socket.write("354 go\r\n");
        } else if (line === "QUIT") socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    };
    socket.on("data", onData);
  };
  const greet = (secure: boolean) => (socket: net.Socket) => {
    serve(socket, secure);
    socket.write("220 mail.test\r\n");
  };
  const server =
    options.implicitTls === true
      ? tls.createServer({ cert: cert?.cert, key: cert?.key }, greet(true))
      : net.createServer(greet(false));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as net.AddressInfo).port, commands, messages };
}

const message: MailMessage = {
  from: "atf@example.test",
  to: ["a@example.test", "b@example.test"],
  subject: "Empfehlung für Flow",
  text: "Zeile 1\n.\nZeile 3 äöü",
};
const trusted = { resolveTarget: async () => ({ address: "127.0.0.1", tls: { ca: [ca] } }), timeoutMs: 3_000 };
const bodyOf = (raw: string): string =>
  Buffer.from(raw.slice(raw.indexOf("\r\n\r\n") + 4), "base64").toString("utf8");

describe.skipIf(cert === undefined)("sendMail over TLS", () => {
  test("STARTTLS: login and message travel only inside TLS", async () => {
    const server = await startServer({ startTls: true, auth: "PLAIN LOGIN" });
    const result = await sendMail({ url: `smtp://user%40x:p%3Aw@localhost:${server.port}` }, message, trusted);
    expect(result).toEqual({ rejected: 0 });
    expect(server.commands.filter((c) => !c.secure).map((c) => c.line)).toEqual([
      "EHLO example.test",
      "STARTTLS",
    ]);
    expect(server.commands.map((c) => c.line)).toContain(
      `AUTH PLAIN ${Buffer.from("\0user@x\0p:w").toString("base64")}`,
    );
    expect(server.commands.map((c) => c.line)).toContain("RCPT TO:<b@example.test>");
    // The lone dot of the text must not end the message early.
    expect(bodyOf(server.messages[0] ?? "")).toBe("Zeile 1\r\n.\r\nZeile 3 äöü");
  });

  test("implicit TLS with AUTH LOGIN", async () => {
    const server = await startServer({ implicitTls: true, auth: "LOGIN" });
    await sendMail({ url: `smtps://user%40x:p%3Aw@localhost:${server.port}` }, message, trusted);
    expect(server.messages).toHaveLength(1);
  });

  test("an untrusted certificate stops the mail before the login", async () => {
    for (const options of [{ startTls: true }, { implicitTls: true }]) {
      const server = await startServer({ ...options, auth: "PLAIN" });
      const scheme = "implicitTls" in options ? "smtps" : "smtp";
      await expect(
        sendMail({ url: `${scheme}://u:p@localhost:${server.port}` }, message, {
          ...trusted,
          resolveTarget: async () => ({ address: "127.0.0.1", tls: {} }),
        }),
      ).rejects.toThrow(/certificate|issuer/i);
      expect(server.commands.some((c) => c.line.startsWith("AUTH"))).toBe(false);
    }
  });

  test("a certificate for another name is refused", async () => {
    const server = await startServer({ implicitTls: true });
    await expect(
      sendMail({ url: `smtps://other.test:${server.port}` }, message, trusted),
    ).rejects.toThrow();
    expect(server.messages).toEqual([]);
  });

  test("data injected before the handshake is refused", async () => {
    const server = await startServer({ startTls: true, inject: "250 injected\r\n" });
    await expect(
      sendMail({ url: `smtp://localhost:${server.port}` }, message, trusted),
    ).rejects.toThrow(/before the TLS handshake/);
    expect(server.messages).toEqual([]);
  });
});

describe("sendMail", () => {
  test("sends nothing without TLS unless the sink allows it, and never a login", async () => {
    const server = await startServer();
    const at = `localhost:${server.port}`;
    await expect(sendMail({ url: `smtp://${at}` }, message, trusted)).rejects.toThrow(/no STARTTLS/);
    await expect(
      sendMail({ url: `smtp://u:p@${at}`, allowPlaintext: true }, message, trusted),
    ).rejects.toThrow(/no STARTTLS/);
    expect(server.commands.every((c) => c.line.startsWith("EHLO"))).toBe(true);
    await sendMail({ url: `smtp://${at}`, allowPlaintext: true }, message, trusted);
    expect(server.messages).toHaveLength(1);
  });

  test("one refused recipient does not cost the others the mail", async () => {
    const server = await startServer({
      reply: (line) => (line === "RCPT TO:<a@example.test>" ? "550 unknown" : undefined),
    });
    const sink = { url: `smtp://localhost:${server.port}`, allowPlaintext: true };
    expect(await sendMail(sink, message, trusted)).toEqual({ rejected: 1 });
    expect(server.messages).toHaveLength(1);
    await expect(
      sendMail(sink, { ...message, to: ["a@example.test"] }, trusted),
    ).rejects.toBeInstanceOf(PermanentSmtpError);
  });

  test("a 4xx answer is temporary, and a silent server times out", async () => {
    const busy = await startServer({
      reply: (line) => (line.startsWith("MAIL") ? "451 try later" : undefined),
    });
    const error = await sendMail(
      { url: `smtp://localhost:${busy.port}`, allowPlaintext: true },
      message,
      trusted,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PermanentSmtpError);

    const silent = net.createServer(() => {});
    servers.push(silent);
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    await expect(
      sendMail(
        { url: `smtp://localhost:${(silent.address() as net.AddressInfo).port}` },
        message,
        { ...trusted, timeoutMs: 50 },
      ),
    ).rejects.toThrow(/timeout/);
  });

  test("the egress policy decides about the mail host", async () => {
    const closed = createRuntimeEgress({});
    await expect(closed.resolveTarget("localhost")).rejects.toThrow(/not allowed/);
    await expect(closed.resolveTarget("10.0.0.5")).rejects.toThrow(/not allowed/);
    const open = createRuntimeEgress({ allowedPrivateHosts: ["10.0.0.5"] });
    expect((await open.resolveTarget("10.0.0.5")).address).toBe("10.0.0.5");
    const listed = createRuntimeEgress({ allowedHosts: ["mail.example.test"] });
    await expect(listed.resolveTarget("other.example.test")).rejects.toThrow(/not allowed/);
  });

  test("headers stay on their lines and non-ASCII subjects are encoded", () => {
    const raw = renderMail(
      { ...message, subject: "Hallo\r\nBcc: x@y.test" },
      new Date("2026-01-02T03:04:05Z"),
    );
    expect(raw).toContain("Subject: Hallo Bcc: x@y.test\r\n");
    expect(raw).toContain("Date: Fri, 02 Jan 2026 03:04:05 +0000\r\n");
    const encoded = renderMail({ ...message, subject: "ü".repeat(60) }, new Date(0));
    const subject = /Subject: ([\s\S]*?)\r\nDate/.exec(encoded)?.[1] ?? "";
    const words = subject.split("\r\n ");
    expect(words.every((w) => w.length <= 75)).toBe(true);
    expect(
      words.map((w) => Buffer.from(w.slice(10, -2), "base64").toString("utf8")).join(""),
    ).toBe("ü".repeat(60));
  });
});
