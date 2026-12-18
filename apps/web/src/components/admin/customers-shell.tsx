"use client";

import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import type { ReactNode } from "react";

/**
 * The screens that deal with customers directly rather than with orders or
 * the shelf: who is waiting for a copy, what people wrote about their books,
 * and a one-off text to someone.
 *
 * Each used to have its own entry in the rail, which gave three screens opened
 * a few times a week the same weight as Orders. They share one entry now and
 * switch with this tab strip, the same way Shop Settings does. The routes are
 * the same as before (the folders sit in a route group, which adds nothing to
 * the URL), so a bookmarked /admin/reviews still opens where it used to.
 *
 * There's no shared heading here: each page keeps its own `<h1>`, because
 * the Waitlist heading carries live counts that a generic title would push
 * further down the page.
 */
export const CUSTOMER_TABS = [
  { href: "/waitlist", label: "Waitlist" },
  { href: "/reviews", label: "Reviews" },
  { href: "/sms", label: "Send SMS" },
] as const;

export function AdminCustomersShell({ children }: { children: ReactNode }) {
  const { locale } = useParams<{ locale: string }>();
  const pathname = usePathname();

  const base = `/${locale}/admin`;

  return (
    <div className="flex flex-col gap-6">
      {/* Same treatment as the Shop Settings tabs. Links, not buttons: each
          tab is a real route that staff bookmark and share. */}
      <div className="border-rule flex gap-1 overflow-x-auto border-b">
        {CUSTOMER_TABS.map((tab) => {
          const href = `${base}${tab.href}`;
          const active = pathname.startsWith(href);

          return (
            <Link
              key={tab.href}
              href={href}
              aria-current={active ? "page" : undefined}
              className={`text-13.5 -mb-px shrink-0 border-b-2 px-4 py-2.5 transition-colors ${
                active ? "border-clay text-ink" : "text-secondary hover:text-ink border-transparent"
              }`}
            >
              {tab.label}
            </Link>
          );
        })}
      </div>

      {children}
    </div>
  );
}
