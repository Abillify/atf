# Deployment Manifest

The `atf.yaml` deployment manifest (ADR 0065): one declared description of a deployment that
compiles into everything the services actually read. The environment stays the runtime
interface — this package never changes what a service reads at boot, it changes where the
values are *authored*.

Package `0.1.0`. Runtime dependency: `zod` only. The YAML reader is a deliberately small
subset parser inside this package (`src/yaml.ts`), so the manifest adds no parser dependency
to the workspace; anything outside the subset fails loudly with a line number instead of
being guessed at.

```ts
import { parseManifest, renderDeployment, formatEnvFile } from "@atf/deployment-manifest";

const manifest = parseManifest(parseYamlSubset(readFileSync("atf.yaml", "utf8")));
const deployment = renderDeployment(manifest);
for (const env of deployment.env) writeFileSync(env.fileName, formatEnvFile(env));
```

## What it checks

- **Structure** (`src/manifest.ts`): a Zod schema with defaults — profile, preset, tenancy,
  identity, services, TLS, signing keys, model providers, the knowledge view switch, and the
  `overrides` escape hatch.
  Secret material is *never* a literal: keys and provider API keys are `file:/path` or
  `env:VAR` references only.
- **Cross-service consistency** (`validateManifest`): multi-tenancy that an override would
  switch RLS off again, `native` TLS without its certificate pair, and a Gate
  `transactionAudience` the Runtime cannot mint are reported together in one pass rather
  than one error per render.

## What it renders

`renderDeployment` (the mapping table lives in `src/render.ts`) produces one env file per
service plus one per Gate, and a Gate config fragment per Gate. `formatHelmValues` and
`formatCompose` project the same mapping onto the platforms — fragments, not whole files,
because images, volumes and ports are platform concerns the manifest does not know.

Rendering is deterministic: sorted keys, stable JSON, no timestamps — the same manifest
always produces byte-identical output, so a rendered tree can be committed and diffed.

Secrets follow the NAME_FILE convention (ADR 0040): a `file:` reference renders as a
`*_FILE` pointer; an `env:` reference renders as a comment naming the variable and is read
from the real environment at boot — the generator never launders a secret into a rendered
file. `overrides` pass through verbatim but are listed in the render report and in every
rendered file's header, so the escape hatch is visible in review.
