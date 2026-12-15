import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/* --------------------------------------------------------------------------
   The two SQL pieces that `orders_open_cod_phone_idx` is built from and that
   the checkout lookup filters on (orders/open-cod-order.ts).

   Kept here, outside both the schema and the orders module, so the index and
   the query take them from one place. Postgres only uses a partial expression
   index when the query repeats the expression and implies the predicate, so a
   change to one copy and not the other would quietly turn the lookup into a
   table scan. The orders module can import the schema, but the schema cannot
   import the orders module, so neither of them is the right home.
   -------------------------------------------------------------------------- */

/**
 * The COD statuses that block a second COD order from the same phone: waiting
 * for approval, approved, and being packed. Once the parcel has shipped, or
 * the order is cancelled, the phone may order again.
 */
export const OPEN_COD_STATUSES = ["PENDING", "PAYMENT_CONFIRMED", "PROCESSING"] as const;

/**
 * "This is a COD order that is still open", with the values written into the
 * SQL as literals rather than sent as bind parameters.
 *
 * That is on purpose. Postgres decides whether a partial index applies while
 * planning, and once it moves a prepared statement to a generic plan it can no
 * longer see parameter values, so it can't tell that `status IN ($1, $2, $3)`
 * matches the index's predicate. Literals always match. The values are
 * constants from this file, never user input.
 */
export const openCodOrderPredicate: SQL = sql.raw(
  `"payment_method" = 'cash-on-delivery' AND "status" IN (${OPEN_COD_STATUSES.map(
    (status) => `'${status}'`,
  ).join(", ")})`,
);

/**
 * A phone column reduced to its last ten digits, after Bangla digits are
 * turned into Latin ones and everything else is dropped. The SQL twin of
 * `phoneMatchKey` in orders/open-cod-order.ts. The unit tests check that the
 * two agree.
 *
 * Written with `[^0-9]` rather than `\D` so there is no backslash to survive
 * the trip through TypeScript, drizzle-kit and the migration file.
 * `translate`, `regexp_replace` and `right` are all immutable, which Postgres
 * requires of an index expression.
 */
export function phoneMatchKeySql(column: AnyPgColumn): SQL {
  return sql`right(regexp_replace(translate(${column}, '০১২৩৪৫৬৭৮৯', '0123456789'), '[^0-9]', '', 'g'), 10)`;
}
