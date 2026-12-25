// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** /flows/health: flow health is a tab of another page now; old links keep working. */

import { redirect } from "next/navigation";

export default function FlowHealthRedirect(): never {
  redirect("/flows?tab=health");
}
