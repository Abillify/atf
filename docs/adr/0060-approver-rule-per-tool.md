<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 60. Who approves: an approver rule per tool

Date: 2026-12-12

## Status

Accepted (2026-12-15). Extends [ADR-0008](0008-autopilot-governance-human-approval-and-drift-guard.md),
[ADR-0045](0045-asymmetric-approval-tokens-in-the-gate.md) and
[ADR-0055](0055-signed-approvals.md).

## Context

Whether the person who triggered a tool call may approve it is one switch per service today:
`APPROVAL_REQUIRE_DIFFERENT_APPROVER` on the Runtime (on in the `regulated` presets) and
`policies.approval.requireDifferentApprover` on the Gate (off by default). Every tool that needs
approval gets the same rule.

That fits neither end. Most tools that need approval need it to stop a mistake, and the user who
asked can confirm them. A second person adds waiting and adds no safety. A few tools, such as a
payment, a deletion or a mail to a customer, need a second person, and some need two. With one
switch, an operator has to choose between four-eyes on everything, which people route around, and
four-eyes on nothing. Nor can a deployment require more than one approver at all.

## Decision

1. **An approver rule per tool.** Wherever a tool is declared as needing approval, it may say who
   approves:

   ```yaml
   approval:
     approvers: self          # self | other | { min: 2 }
     scope: approvals:finance # optional: who may approve at all
   ```

   - `self`: the requester may confirm. This protects against mistakes, not against the requester.
   - `other`: one principal other than the requester, of the same tenant, holding the scope.
   - `{ min: n }`: n distinct principals, none of them the requester. `n` is at most 5.

   On the Runtime the rule sits next to `requiresApproval` on the node and in the tool-authorization
   policy. On the Gate it sits on a rule with `effect: approval`.

2. **The global switch becomes the default.** A tool without a rule gets the service default:
   `other` where `APPROVAL_REQUIRE_DIFFERENT_APPROVER` / `requireDifferentApprover` is on, `self`
   otherwise. Existing deployments behave exactly as before.

3. **The strictest rule wins.** A call can be gated by a node, the global tool list, the
   tool-authorization policy and a Gate. The order is `self` < `other` < `{ min: 2 }` < `{ min: 3 }`
   and so on, and the strictest rule that matches applies. The scopes of all matching rules are
   required together. A Gate never relaxes what the Runtime asked for, and the Runtime never relaxes
   a Gate.

4. **Identity comes from the verified caller.** Requester and approvers are compared by verified
   subject and tenant, never by a name in the request body. A principal counts once, however many
   tokens it holds. An approver who cannot be identified, such as one using the one-click capability
   link, satisfies only `self`. An approval-token minting service, i.e. the Runtime that relays to
   the Gate, is never counted as an approver.

5. **One denial ends it.** Under `{ min: n }` the first denial rejects the call. A timeout before the
   quorum is reached is a denial. Silence stays a denial (ADR-0008).

6. **Signed approvals per approver.** Where approvals must be signed (ADR-0055), each approval of a
   quorum carries its own WebAuthn assertion from its own enrolled key, over the same canonical
   payload. Two assertions from one subject count once.

7. **The evidence names the rule.** The audit entry, the debug trace and the receipt record the rule
   that applied, the rules it was derived from, and every approver with the time of the decision. A
   holder of the receipt can check that the quorum was met.

8. **The production gate checks the rule, not only the switch.** It warns when a tool that is not
   declared read-only and can be reached from tainted input requires only `self`.
   `enforcementLevel: strict` makes that fatal. A flow or Gate config with `{ min: n }` and no
   approval gate, or with `scope` set and nobody able to hold it, fails at load.

## Consequences

- Positive: four-eyes where it matters and one click everywhere else, so approvals stay enabled in
  practice.
- Positive: two-person rules, which banking and public-sector processes ask for, need no glue
  outside ATF.
- Positive: the receipt shows which rule was in force, not just that someone approved.
- Negative: a pending approval now has state: who has approved and how many are still missing. In
  multi-replica deployments that state must be shared (Redis, as for distributed approvals today);
  per-process state cannot hold a quorum.
- Negative: approver inboxes have to show partial quorums ("1 of 2"), and the Control UI, the chat
  integration and MCP elicitation (ADR-0044) each need that view.
- Negative: more rules to review. A tool's rule is spread across node, policy and Gate, and only the
  effective rule in the trace says what applied. Control should show the effective rule per tool.
- Limit: `other` and `{ min: n }` are only as good as identity. Two accounts of one person, or an
  IdP in which a user can create principals, defeat them.
- Limit: a quorum does not make the approvers independent of each other. Who may approve together
  is a question for `scope` and the organization, not for this rule.
