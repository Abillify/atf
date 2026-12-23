# Security advisories (CSAF 2.0)

This directory publishes machine-readable security advisories for ATF in the
[Common Security Advisory Framework (CSAF) version 2.0](https://docs.oasis-open.org/csaf/csaf/v2.0/csaf.html),
the format the Cyber Resilience Act reporting chain expects (see
[ADR 0062](../../docs/adr/0062-support-period-and-vulnerability-handling.md)
and [SECURITY.md](../../SECURITY.md)).

## Format

Every advisory is a single JSON document that validates against the official
OASIS schema:
[csaf_json_schema.json](https://docs.oasis-open.org/csaf/csaf/v2.0/csaf_json_schema.json)
(JSON Schema draft 2020-12).

Required minimum for each advisory:

- `document.category` — `csaf_security_advisory`
- `document.csaf_version` — `2.0`
- `document.publisher` — category `vendor`, name `Abillify Technology GmbH`,
  namespace `https://aiperator.dev`
- `document.tracking` — `id`, `version`, `status`, `initial_release_date`,
  `current_release_date`, `revision_history`, `generator`
- `product_tree` — the affected ATF components (products are identified by
  package URL, e.g. `pkg:oci/atf-runtime`, plus the npm package names of the
  apps and `@atf/*` packages)
- `vulnerabilities` — at least one entry with `cve` or `ids`, a `title`,
  `notes`, `product_status` and, where applicable, `remediations` and `scores`

## Naming

`atf-YYYY-NNNN.json`

- `YYYY` — calendar year the advisory identifier was assigned in
- `NNNN` — zero-padded sequence number, starting at `0001` per year

The `document.tracking.id` must equal the file name without the extension
(for example `atf-2027-0001`), and `document.tracking.status` must be `final`
before a file lands here — drafts stay in the private incident process until
the fix is released.

## Process

1. A confirmed vulnerability gets an advisory ID when the fix is scheduled
   (see [the incident runbook](../../docs/runbooks/incident.md)).
2. The advisory is written alongside the fix and reviewed with it, so the
   release that contains the fix and the advisory ship together.
3. Publication happens with the release that contains the fix; the advisory is
   attached to the GitHub release notes and, for incidents in scope of
   EU CRA Article 14, mirrors what was reported through ENISA's Single
   Reporting Platform.
4. Corrections get a new `tracking.version` with a `revision_history` entry;
   the file name never changes.

## Verifying an advisory locally

Any CSAF 2.0 validator works, for example
[`@secvisogram/csaf-validator-lib`](https://www.npmjs.com/package/@secvisogram/csaf-validator-lib).
It is a library without a command line program, so call it from a script. Run this in an empty
directory outside the repository:

```bash
npm init -y && npm install --ignore-scripts @secvisogram/csaf-validator-lib@4.0.1
cat > validate.mjs <<'EOF'
import { readFileSync } from "node:fs";
import validateStrict from "@secvisogram/csaf-validator-lib/validateStrict.js";
import * as mandatory from "@secvisogram/csaf-validator-lib/mandatoryTests.js";
import { csaf_2_0_strict } from "@secvisogram/csaf-validator-lib/schemaTests.js";

const advisory = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { isValid, tests } = await validateStrict([csaf_2_0_strict, ...Object.values(mandatory)], advisory);
for (const t of tests) for (const e of t.errors) console.error(t.name, e.instancePath, e.message);
console.log(isValid ? "valid" : "not valid");
process.exit(isValid ? 0 : 1);
EOF
node validate.mjs /path/to/atf-YYYY-NNNN.json
```

Advisories here are also mirrored as GitHub security advisories when the
repository's private-vulnerability-reporting feature is enabled; the GitHub
advisory URL is recorded in `document.references`.
