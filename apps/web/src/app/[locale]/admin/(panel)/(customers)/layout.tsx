import type { ReactNode } from "react";

import { AdminCustomersShell } from "@/components/admin/customers-shell";

/**
 * Puts Waitlist, Reviews and Send SMS behind one rail entry, with a tab strip
 * to switch between them. `(customers)` is a route group, so it adds nothing to
 * the URL. A server component: `AdminCustomersShell` is the client boundary.
 */
export default function AdminCustomersLayout({ children }: { children: ReactNode }) {
  return <AdminCustomersShell>{children}</AdminCustomersShell>;
}
