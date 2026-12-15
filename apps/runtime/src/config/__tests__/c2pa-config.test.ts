// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Startup validation of the C2PA credential pair (WS15-T02, ADR 0071).
 *
 * `loadConfig()` must fail (exit 1, precise stderr) when only one of
 * C2PA_SIGNING_KEY / C2PA_SIGNING_CERT is set or when the pair violates the
 * C2PA certificate profile, and must warn (without failing) on a self-signed
 * end-entity certificate. Fixtures are synthetic openssl certificates.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  C2paCertFixtures,
  CONFORMANT_EE_EXTENSIONS,
  hasOpenssl,
} from "../../compliance/__tests__/c2pa-test-certs";
import { loadConfig } from "../index.js";

let savedEnv: NodeJS.ProcessEnv;
const TEST_FLOWS_DIR = "/tmp/aiperator-c2pa-config-test-flows";

beforeEach(() => {
  savedEnv = { ...process.env };
  delete process.env.C2PA_SIGNING_KEY;
  delete process.env.C2PA_SIGNING_KEY_FILE;
  delete process.env.C2PA_SIGNING_CERT;
  delete process.env.C2PA_MODE;
  delete process.env.C2PA_SIDECAR_SOCKET;
  delete process.env.PROXY_ENDPOINTS;
  delete process.env.APP_ENV;
  // The operational profile overrides APP_ENV, and the env-defaults snapshot
  // test leaves ATF_PROFILE=production behind at collection time — pin it here
  // so the production-warning tests see the profile they claim to set.
  delete process.env.ATF_PROFILE;
  delete process.env.ATF_PRESET;
  delete process.env.PROFILE;
  delete process.env.FLOWS_DIR;
  process.env.FLOWS_DIR = TEST_FLOWS_DIR;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

/** Runs loadConfig() with mocked exit/stderr; returns stderr, exit code, config. */
function runLoadConfig(envOverrides: Record<string, string>): {
  stderrOutput: string[];
  exitCode: number | undefined;
  config: ReturnType<typeof loadConfig> | undefined;
} {
  Object.assign(process.env, envOverrides);
  const stderrOutput: string[] = [];
  let exitCode: number | undefined;
  const originalExit = process.exit.bind(process);
  const originalStderr = process.stderr.write.bind(process.stderr);
  (process as NodeJS.Process).exit = ((code?: number) => {
    exitCode = code;
    throw new Error(`process.exit(${code})`);
  }) as typeof process.exit;
  process.stderr.write = (chunk: unknown) => {
    stderrOutput.push(String(chunk));
    return true;
  };
  try {
    const config = loadConfig();
    return { stderrOutput, exitCode: undefined, config };
  } catch (err) {
    const msg = (err as Error).message;
    if (!msg.startsWith("process.exit(")) throw err;
    return { stderrOutput, exitCode, config: undefined };
  } finally {
    (process as NodeJS.Process).exit = originalExit;
    process.stderr.write = originalStderr;
  }
}

const skip = !hasOpenssl();
const fixtures = skip ? null : new C2paCertFixtures();

describe.skipIf(skip)("loadConfig() C2PA credentials", () => {
  test("accepts a conformant key/cert pair and exposes it on the config", () => {
    const f = fixtures;
    if (!f) throw new Error("fixtures unavailable");
    const ee = f.issue("cfgok", CONFORMANT_EE_EXTENSIONS);
    const result = runLoadConfig({
      C2PA_SIGNING_KEY: ee.keyPem,
      C2PA_SIGNING_CERT: f.chainPem(ee),
    });
    expect(result.exitCode).toBeUndefined();
    expect(result.config?.c2paSigningKey).toBe(ee.keyPem);
    expect(result.config?.c2paSigningCert).toBe(f.chainPem(ee));
    expect(result.stderrOutput.join("")).not.toContain("C2PA");
  });

  test("fails when only C2PA_SIGNING_KEY is set", () => {
    const f = fixtures;
    if (!f) throw new Error("fixtures unavailable");
    const ee = f.issue("cfgkeyonly", CONFORMANT_EE_EXTENSIONS);
    const result = runLoadConfig({ C2PA_SIGNING_KEY: ee.keyPem });
    expect(result.exitCode).toBe(1);
    expect(result.stderrOutput.join("")).toContain("must be set together");
    expect(result.stderrOutput.join("")).toContain(
      "C2PA_SIGNING_CERT is missing",
    );
  });

  test("fails when only C2PA_SIGNING_CERT is set", () => {
    const f = fixtures;
    if (!f) throw new Error("fixtures unavailable");
    const ee = f.issue("cfgcertonly", CONFORMANT_EE_EXTENSIONS);
    const result = runLoadConfig({ C2PA_SIGNING_CERT: f.chainPem(ee) });
    expect(result.exitCode).toBe(1);
    expect(result.stderrOutput.join("")).toContain(
      "C2PA_SIGNING_KEY is missing",
    );
  });

  test("fails with the profile message when the pair is broken", () => {
    const f = fixtures;
    if (!f) throw new Error("fixtures unavailable");
    const ee = f.issue("cfgbad", [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth",
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid:always",
    ]);
    const result = runLoadConfig({
      C2PA_SIGNING_KEY: ee.keyPem,
      C2PA_SIGNING_CERT: f.chainPem(ee),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderrOutput.join("")).toContain("no accepted EKU");
  });

  test("warns but succeeds for a self-signed end-entity certificate", () => {
    const f = fixtures;
    if (!f) throw new Error("fixtures unavailable");
    const ee = f.selfSignedEe([
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=1.3.6.1.4.1.62558.2.1",
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid:always",
    ]);
    const result = runLoadConfig({
      C2PA_SIGNING_KEY: ee.keyPem,
      C2PA_SIGNING_CERT: ee.certPem,
    });
    expect(result.exitCode).toBeUndefined();
    expect(result.stderrOutput.join("")).toContain("self-signed");
  });
});

/**
 * `C2PA_MODE` / `C2PA_SIDECAR_SOCKET` (WS15-T05, ADR 0071): the mode is off
 * by default, enabling it without credentials fails startup, and a production
 * deployment serving images unsigned is warned about once.
 */
describe("loadConfig() C2PA marking mode", () => {
  test("defaults to off with the documented sidecar socket", () => {
    const result = runLoadConfig({});
    expect(result.exitCode).toBeUndefined();
    expect(result.config?.c2paMode).toBe("off");
    expect(result.config?.c2paSidecarSocket).toBe("/run/atf-c2pa/c2pa.sock");
    expect(result.stderrOutput.join("")).not.toContain("C2PA");
  });

  test("honours an explicit socket override", () => {
    const result = runLoadConfig({
      C2PA_SIDECAR_SOCKET: "/tmp/atf/c2pa.sock",
    });
    expect(result.exitCode).toBeUndefined();
    expect(result.config?.c2paSidecarSocket).toBe("/tmp/atf/c2pa.sock");
  });

  test("rejects an unknown mode", () => {
    const result = runLoadConfig({ C2PA_MODE: "watermark" });
    expect(result.exitCode).toBe(1);
    expect(result.stderrOutput.join("")).toContain("C2PA_MODE");
  });

  test("fails when the mode is enabled without credentials", () => {
    for (const mode of ["embed", "sidecar"]) {
      const result = runLoadConfig({ C2PA_MODE: mode });
      expect(result.exitCode).toBe(1);
      const stderr = result.stderrOutput.join("");
      expect(stderr).toContain(`C2PA_MODE=${mode} requires C2PA_SIGNING_KEY`);
      expect(stderr).toContain("C2PA_MODE=off");
    }
  });

  test("accepts an enabled mode once the credential pair is present", () => {
    const f = fixtures;
    if (!f) throw new Error("fixtures unavailable");
    const ee = f.issue("cfgmode", CONFORMANT_EE_EXTENSIONS);
    const result = runLoadConfig({
      C2PA_MODE: "embed",
      C2PA_SIGNING_KEY: ee.keyPem,
      C2PA_SIGNING_CERT: f.chainPem(ee),
    });
    expect(result.exitCode).toBeUndefined();
    expect(result.config?.c2paMode).toBe("embed");
  });

  test("warns in production when images are served without credentials", () => {
    const result = runLoadConfig({
      APP_ENV: "production",
      PROXY_ENDPOINTS: "embeddings,images",
    });
    expect(result.exitCode).toBeUndefined();
    const stderr = result.stderrOutput.join("");
    expect(stderr).toContain("C2PA_MODE=off");
    expect(stderr).toContain("no Content Credentials");
  });

  test("stays quiet in production when marking is enabled", () => {
    const f = fixtures;
    if (!f) throw new Error("fixtures unavailable");
    const ee = f.issue("cfgquiet", CONFORMANT_EE_EXTENSIONS);
    const result = runLoadConfig({
      APP_ENV: "production",
      PROXY_ENDPOINTS: "images",
      C2PA_MODE: "embed",
      C2PA_SIGNING_KEY: ee.keyPem,
      C2PA_SIGNING_CERT: f.chainPem(ee),
    });
    expect(result.exitCode).toBeUndefined();
    expect(result.stderrOutput.join("")).not.toContain("Content Credentials");
  });

  test("stays quiet when the images endpoint is not exposed", () => {
    const result = runLoadConfig({
      APP_ENV: "production",
      PROXY_ENDPOINTS: "embeddings,rerank",
    });
    expect(result.exitCode).toBeUndefined();
    expect(result.stderrOutput.join("")).not.toContain("C2PA");
  });

  test("does not warn outside production", () => {
    const result = runLoadConfig({
      APP_ENV: "development",
      PROXY_ENDPOINTS: "images",
    });
    expect(result.exitCode).toBeUndefined();
    expect(result.stderrOutput.join("")).not.toContain("C2PA");
  });
});
