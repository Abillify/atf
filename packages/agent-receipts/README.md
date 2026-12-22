# @atf/agent-receipts

Receipts for the actions of AI agents, after two Internet-Drafts:

| Profile | Draft | Form |
| --- | --- | --- |
| `noa` | [draft-noa-scitt-ai-agent-receipt-01](https://datatracker.ietf.org/doc/draft-noa-scitt-ai-agent-receipt/) | closed JSON record with an Ed25519 signature, hash chain, signed checkpoint, COSE envelope (SCITT Signed Statement, RFC 9943) |
| `acta` | [draft-farley-acta-signed-receipts-04](https://datatracker.ietf.org/doc/draft-farley-acta-signed-receipts/) | JSON envelope signed over JCS, links between receipts |

The package issues and verifies both. It runs on WebCrypto and needs no server and no network; its only
dependency is the CBOR code of `@atf/security-kit`. Both documents are drafts and may change. The
package follows the versions named above, not later ones.

## Verify

```sh
bun run verify --keys jwks.json receipt.json
bun run verify --keys jwks.json --chain receipts.jsonl --checkpoint checkpoint.json --manifest agents.json
```

Exit status: 0 valid, 1 a check failed, 2 undecidable (for example no trusted key), 64 wrong usage.

```ts
import { keyringFromJwks, verifyChain } from "@atf/agent-receipts";

const keys = await keyringFromJwks(jwks);
const report = await verifyChain(receipts, { keys, checkpoint });
```

A report names every check that did not pass, and `limits` says what must not be concluded from it.
Parse receipts with `parseJson`, not with `JSON.parse`: the latter silently drops duplicate members.

## Conformance

Run `bun test`. The vectors are plain data, for use by other implementations too:

- [`vectors/noa`](vectors/noa): 84 cases (62 receipts and envelopes, 22 chains). The draft has no
  public vectors we could find, so these are ours. The expected results were written by hand from the
  draft. `bun run vectors` rebuilds the files, `bun run vectors:check` compares them.
- [`vectors/acta`](vectors/acta): the public vectors of the ACTA test suite, copied unchanged, under
  their own licence (Apache-2.0).

The checks that a verifier is most likely to miss, and where they are:

| Rule | Draft | Code |
| --- | --- | --- |
| `chain.hash` is recomputed | noa 4.2 | `noa-verify.ts` `judge` |
| Both signatures checked and reported apart | noa 4.2 | `noa-envelope.ts` |
| Only COSE algorithm -19, deterministic header, tag 18 | noa 4.1 | `noa-envelope.ts` `openEnvelope` |
| Small-order and non-canonical keys refused | noa 4.2 | `signature.ts` |
| All chain conditions reported, not the first | noa 5.1 | `noa-verify.ts` `conditionsOf` |
| A bad checkpoint never fails the chain | noa 5.1 | `noa-verify.ts` `tailOf` |
| A key inside the receipt is never used | acta 8.5 | `acta.ts` `checkSignature` |
| `invalid` outweighs `undecidable` | acta 5.4 | `acta.ts` `verifyActaReceipt` |

## Decisions where a draft leaves room

- noa strings outside NFC are refused; `allowNonNfc` accepts them. They are never normalized.
- noa receipts may be presented in any order, `chain.seq` orders them. A receipt whose predecessor is
  missing counts as a gap, not as a broken link: nobody saw what it points to.
- The identity manifest has no format in the noa draft. The CLI reads `{"<agent.id>": ["<kid>"]}`.
- The verification equation is the one of the WebCrypto backend. `signature.test.ts` builds a signature
  that only the cofactored equation accepts, and Bun refuses it as the noa draft demands. Run that
  test on any other backend before you rely on it there.
- `revoked_at` on a key is defined by neither draft. ACTA checks honour it only with `checkRevocation`.

## Not implemented

- Certificate headers `x5t` and `x5chain`: ignored, as the noa draft allows.
- Registration with a transparency service. `envelopeReceipt` produces the statement for it.
- Outcome and observation artifacts: the noa draft names them and defines no format.
- The outer COSE structure must be in shortest form, although the noa draft demands that only of the
  protected header.
- The ACTA timeliness rule, which its test suite proposes and the draft does not contain.
- [draft-thaha-scitt-agent-execution-evidence](https://datatracker.ietf.org/doc/draft-thaha-scitt-agent-execution-evidence/).

## Status as a reference implementation

Ready: both roles of both profiles, vectors with an independent origin for ACTA, reports that follow
the vocabulary of the drafts. Open, and not for code to decide:

- **CBOR code.** `@atf/security-kit`, which the noa envelope uses, is under the Elastic License 2.0. Who
  wants to use this package under Apache-2.0 alone has to replace that import (one in `src`, one in
  `scripts`).
- **Second implementation.** The noa vectors need a run by somebody else's verifier.
- **Publication.** Nothing was submitted to the authors, the SCITT working group or a test suite.

## Licence

This package is licensed under the [Apache License 2.0](LICENSE), unlike the rest of ATF, which is
under the Elastic License 2.0. Its dependency `@atf/security-kit` keeps the Elastic License.
