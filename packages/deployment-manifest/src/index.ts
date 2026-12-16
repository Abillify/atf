// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * `@atf/deployment-manifest` — the declared source of an ATF deployment.
 *
 * `atf.yaml` says what a deployment *is* (profile, tenancy, identity,
 * services, TLS, keys); this package validates it and compiles it into the
 * per-service environment the services already read (ADR 0065). The services
 * never depend on this package — only the generator (`scripts/atf-config.ts`)
 * and the doctor do.
 */

export {
  MANIFEST_API_VERSION,
  manifestSchema,
  parseManifest,
  validateManifest,
  type GateService,
  type Manifest,
  type ManifestIssue,
  type Provider,
  type SecretRef,
} from "./manifest.ts";
export {
  YamlError,
  parseYamlSubset,
  type YamlValue,
} from "./yaml.ts";
export {
  atfProfileValue,
  formatEnvFile,
  formatEnvValue,
  renderDeployment,
  type RenderedDeployment,
  type RenderedEnv,
  type RenderedGateFragment,
  type RenderReport,
  type RenderTarget,
} from "./render.ts";
export { formatCompose, formatHelmValues } from "./format.ts";
