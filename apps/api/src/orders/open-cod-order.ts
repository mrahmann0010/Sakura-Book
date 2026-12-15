import { and, isNull, ne, or, sql } from "drizzle-orm";
import type { Executor } from "../db/db.types";
import { openCodOrderPredicate, phoneMatchKeySql } from "../db/open-cod-order.sql";
import { orders } from "../db/schema";
import type { OrderStatus } from "./order-status.machine";

export { OPEN_COD_STATUSES } from "../db/open-cod-order.sql";

/* --------------------------------------------------------------------------
   "Does this phone already have a cash-on-delivery order on the way?"

   COD takes no money at checkout, so nothing stops a customer who saw no
   confirmation from ordering again, and again. Every repeat holds stock and
   lands in the approval queue looking like a real order. The owner's rule:
   while one COD order from a phone is still open (PENDING, PAYMENT_CONFIRMED
   or PROCESSING), that phone cannot place another. The checkout names the
   open order instead.

   COD only, on both sides. A verified payment is a different kind of order,
   so a prepaid order neither blocks nor is blocked.
   -------------------------------------------------------------------------- */

/**
 * The part of a phone number two orders are compared on: its last ten digits,
 * after Bangla digits are turned into Latin ones and everything else is
 * dropped.
 *
 * `customer_phone` is stored as the customer typed it, so `01712-345678`,
 * `+8801712345678` and `০১৭১২৩৪৫৬৭৮` are one phone stored three ways. Ten
 * digits is the national number without the leading 0 (`1712345678`), and it
 * is what all three end in.
 *
 * Null when there are fewer than ten digits. There is nothing reliable to
 * match on, so the check is skipped rather than matching unrelated numbers.
 *
 * `phoneMatchKeySql` is the same rule in SQL, and the index is built on it.
 */
export function phoneMatchKey(phone: string): string | null {
  const digits = phone
    .replace(/[০-৯]/g, (digit) => String(digit.charCodeAt(0) - 0x09e6))
    .replace(/[^0-9]/g, "");

  return digits.length >= 10 ? digits.slice(-10) : null;
}

/** The open COD order already holding a phone, as much of it as a caller needs. */
export type OpenCodOrder = { orderNumber: string; status: OrderStatus };

/**
 * The open COD order for this phone match key, or undefined when there is none.
 *
 * Served by `orders_open_cod_phone_idx`, a partial index on the same
 * expression and predicate, so this is an index lookup into a set that only
 * ever holds the COD orders currently in progress.
 *
 * @param idempotencyKey the checkout asking. An order placed under the same key
 *   is not a second order but this one, retried, and is left out here so the
 *   insert reaches the idempotency index and replays it. Without this, two
 *   copies of one request racing each other would see the second one refused
 *   as a duplicate of the first.
 */
export async function findOpenCodOrder(
  executor: Executor,
  matchKey: string,
  idempotencyKey: string,
): Promise<OpenCodOrder | undefined> {
  const [open] = await executor
    .select({ orderNumber: orders.orderNumber, status: orders.status })
    .from(orders)
    .where(
      and(
        sql`${phoneMatchKeySql(orders.customerPhone)} = ${matchKey}`,
        openCodOrderPredicate,
        or(isNull(orders.idempotencyKey), ne(orders.idempotencyKey, idempotencyKey)),
      ),
    )
    // Oldest first: if two ever exist (from before this check), the first one
    // is the order the customer is waiting on.
    .orderBy(orders.createdAt)
    .limit(1);

  return open;
}
