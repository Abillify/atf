"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /assistants — operator view of the per-user assistant estate.
 *
 * Reached with an operator role, so it spans users. A user's own assistant settings
 * live on the `/v1/assistants` API their client calls with their own identity; this
 * page is the operator counterpart and owns the `constraints` soul write class.
 */

import type React from "react";
import { AssistantsPanel } from "../../../components/AssistantsPanel";
import { translate } from "../../../lib/i18n";
import { PageShell } from "../../../components/PageShell";

export default function AssistantsPage(): React.JSX.Element {
  return (
    <PageShell page="/assistants" description={translate("assistants.everyUserSPersonalAssistant")}>
      <AssistantsPanel />
    </PageShell>
  );
}
