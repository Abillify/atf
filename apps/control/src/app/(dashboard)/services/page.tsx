// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** /services: the list of service interfaces is a tab of another page now; old links keep working. */

import { redirect } from "next/navigation";

export default function ServicesRedirect(): never {
  redirect("/mcp?tab=services");
}
