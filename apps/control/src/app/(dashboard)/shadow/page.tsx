// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** /shadow: shadow mode is a tab of another page now; old links keep working. */

import { redirect } from "next/navigation";

export default function ShadowRedirect(): never {
  redirect("/canary?tab=shadow");
}
