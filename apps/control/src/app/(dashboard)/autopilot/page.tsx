// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** /autopilot: the autopilot is a tab of another page now; old links keep working. */

import { redirect } from "next/navigation";

export default function AutopilotRedirect(): never {
  redirect("/optimizer?tab=autopilot");
}
