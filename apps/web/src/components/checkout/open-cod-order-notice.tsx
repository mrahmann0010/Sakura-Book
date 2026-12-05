"use client";

import Link from "next/link";
import { useTranslation } from "react-i18next";

import { Notice } from "@/components/ui";
import { ApiError } from "@/lib/api/client";
import { messengerDraftUrl } from "@/lib/contact";

/**
 * The open COD order number, if that is why the checkout was refused
 * (`COD_ORDER_ALREADY_OPEN`: this phone already has a cash-on-delivery order
 * that hasn't shipped). Null for every other failure.
 *
 * Both the code and a usable order number are checked, because the notice is
 * built around naming that order. Without one, the caller falls back to the
 * generic error.
 */
export function openCodOrderNumberOf(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== "COD_ORDER_ALREADY_OPEN") return null;

  const orderNumber = error.body?.details?.orderNumber;

  return typeof orderNumber === "string" && orderNumber ? orderNumber : null;
}

/**
 * The message drafted into Messenger. Always Bangla, because the shop's team
 * reads the inbox in Bangla, like `codConfirmationMessage`.
 */
function openOrderMessage(orderNumber: string): string {
  return `আমার অর্ডার ${orderNumber} সম্পর্কে কথা বলতে চাই।`;
}

/**
 * Told instead of placing a second COD order. The customer most likely thinks
 * their first order didn't go through, so this names it, links to it, and
 * points to Facebook for anything they want to change.
 */
export function OpenCodOrderNotice({
  orderNumber,
  orderHref,
}: {
  orderNumber: string;
  orderHref: string;
}) {
  const { t } = useTranslation();

  return (
    <Notice tone="error" lead={t("checkout.codOrderOpenLead")}>
      {t("checkout.codOrderOpen", { orderNumber })}{" "}
      <Link href={orderHref} className="text-clay hover:text-clay-deep font-semibold">
        {t("checkout.codOrderOpenTrack")}
      </Link>
      {" · "}
      <a
        href={messengerDraftUrl(openOrderMessage(orderNumber))}
        target="_blank"
        rel="noopener noreferrer"
        className="text-clay hover:text-clay-deep font-semibold"
      >
        {t("checkout.codOrderOpenMessage")}
      </a>
    </Notice>
  );
}
