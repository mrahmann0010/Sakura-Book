import { Injectable, Logger } from "@nestjs/common";
import {
  normaliseBdPhone,
  TIER_REGION_SLUG,
  zoneById,
  type Order,
  type PlaceOrderRequest,
  type ShippingZone,
} from "@sakura/contracts";
import { eq, sql, type SQL } from "drizzle-orm";
import { toPostgresError } from "../common/errors";
import { CouponsService } from "../coupons";
import { DbService } from "../db/db.service";
import type { Transaction } from "../db/db.types";
import { orderItems, orders, orderStatusHistory } from "../db/schema";
import { InventoryService } from "../inventory";
import { PricingService, type PricedCart } from "../pricing";
import { RegionsService } from "../shipping";
import {
  WaitlistFulfillmentService,
  WaitlistInviteInvalidError,
  WaitlistInviteService,
} from "../waitlist";
import { generateOrderNumber, ORDER_NUMBER_ATTEMPTS } from "./order-number";
import { firstClaimKey } from "@project-sakura/pay";
import {
  CartNotOrderableError,
  CodOrderAlreadyOpenError,
  CouponNotApplicableError,
  OrderNumberExhaustedError,
  TransactionIdAlreadyUsedError,
  WaitlistInviteMismatchError,
} from "./order.errors";
import { findOpenCodOrder, phoneMatchKey } from "./open-cod-order";
import { findTransactionIdClaim } from "./transaction-id-claim";
import { toOrderResponse, type OrderRow } from "./order.mapper";
import { findOrder } from "./order.query";

/**
 * Placing an order. The one write path a customer can reach.
 *
 * This is the use-case service of §3.3: it owns the transaction and passes the
 * handle down to every collaborator, none of which opens one itself. What has
 * to be atomic is the whole set — stock decremented, coupon use consumed,
 * order and its lines and its first status event written — because any subset
 * committing on its own is either inventory we cannot sell or a discount
 * granted for an order that does not exist.
 *
 * The client sends items, a customer, and optionally a coupon code. It does not
 * send a total, and if it did, nothing here would read it.
 */
@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  constructor(
    private readonly dbService: DbService,
    private readonly pricingService: PricingService,
    private readonly inventoryService: InventoryService,
    private readonly couponsService: CouponsService,
    private readonly regionsService: RegionsService,
    private readonly waitlistInviteService: WaitlistInviteService,
    private readonly waitlistFulfillmentService: WaitlistFulfillmentService,
  ) {}

  /**
   * @returns the order, and whether this call is the one that created it.
   *
   * The flag is how the controller picks 201 vs 200 for a replay. It is
   * returned rather than signalled by throwing, because a replay is a success:
   * the customer's intent ("place this order once") has been satisfied, and
   * the only correct response is the order itself.
   */
  async placeOrder(
    request: PlaceOrderRequest,
    idempotencyKey: string,
  ): Promise<{ order: Order; created: boolean }> {
    /* Cheap path first: a retry after a completed request, a double-submit
       from a second tab, a customer hitting back and pressing the button
       again. None of those should open a transaction or touch stock. This is
       an optimisation and not the guarantee — the guarantee is the unique
       index, caught below. */
    const existing = await this.findByIdempotencyKey(idempotencyKey);
    if (existing) return { order: toOrderResponse(existing), created: false };

    try {
      const orderId = await this.dbService.db.transaction((tx) =>
        this.writeOrder(request, idempotencyKey, tx),
      );

      const created = await this.findById(orderId);
      // Unreachable: the transaction above committed this row. Guarded rather
      // than asserted so a future change that makes it reachable fails loudly.
      if (!created) throw new Error(`Order ${orderId} vanished after commit`);

      return { order: toOrderResponse(created), created: true };
    } catch (error) {
      const replayed = await this.replayOf(error, idempotencyKey);
      if (replayed) return { order: toOrderResponse(replayed), created: false };

      await this.rethrowReusedTransactionId(error, request);

      throw error;
    }
  }

  /**
   * Turn the unique index's 23505 into the same refusal the pre-flight read
   * gives, for the one checkout that gets past that read.
   *
   * This is the losing half of the race `rejectReusedTransactionId` cannot
   * see: both checkouts read an unspent receipt, both insert, and the second
   * commit is refused by `orders_transaction_id_live_unique_idx`. Without this
   * the customer would get postgres-error.mapper's generic 409 ALREADY_EXISTS,
   * which is both unexplained and, to a customer who is not double-submitting,
   * simply wrong.
   *
   * The claim is looked up again rather than assumed, because by now the
   * winning row has committed and can be named — which is the whole reason a
   * query still exists alongside the constraint.
   */
  private async rethrowReusedTransactionId(
    error: unknown,
    request: PlaceOrderRequest,
  ): Promise<void> {
    if (!isUniqueViolationOn(error, TRANSACTION_ID_CONSTRAINT)) return;

    const transactionId = request.customer.transactionId ?? "";
    const claim = await findTransactionIdClaim(this.dbService.db, transactionId);

    this.logger.warn(
      `Checkout lost the receipt race for transaction ID already recorded against ` +
        `${claim?.orderNumber ?? "an order that is no longer readable"}`,
    );

    throw new TransactionIdAlreadyUsedError(transactionId, claim?.orderNumber ?? "another order");
  }

  /**
   * Everything that must commit together.
   *
   * The order of operations is not arbitrary. Pricing runs first and inside
   * the transaction, so the prices charged are the ones the stock decrement is
   * about to be taken against. Stock moves before the order row is written,
   * because a decrement that fails must abort before anything customer-facing
   * exists. Coupon redemption is last of the guarded writes for the same
   * reason: it is the one with a hard usage cap.
   */
  private async writeOrder(
    request: PlaceOrderRequest,
    idempotencyKey: string,
    tx: Transaction,
  ): Promise<string> {
    /* Before anything is priced or decremented: is this receipt already spent?
       First because it is the cheapest refusal available and the only one that
       touches no other row — a checkout rejected here has moved no stock and
       consumed no coupon, so there is nothing for the rollback to undo. */
    await this.rejectReusedTransactionId(request, tx);

    /* Same position for the same reason: a phone that already has a COD order
       in progress is refused before any stock or coupon is touched. */
    await this.rejectOpenCodOrder(request, idempotencyKey, tx);

    // Same reasoning, same position: spending an invalid/expired/already-used
    // token is the next cheapest refusal, and it must happen before pricing so
    // a rejected invite never touches stock either. The guarded UPDATE inside
    // consume() re-checks unused-and-unexpired itself — this does not trust
    // whatever the checkout page rendered a minute ago.
    const invite = request.inviteToken ? await this.consumeInvite(request, tx) : undefined;

    /* No token, but this customer may still be holding copies of their own.
       Same position in the transaction and for the same reason as the line
       above: it has to happen before pricing so the copies it frees are copies
       this basket can be priced against.

       Only when no token was sent. A checkout that carried one has already
       spent the entry it belonged to, and the LOCKED-mode rules in
       `consumeInvite` are the caller's whole contract — quietly spending a
       second hold underneath them would make a refused-then-accepted basket
       possible for reasons no error message mentions. */
    const held = invite
      ? []
      : await this.waitlistInviteService.consumeForCustomer(
          request.customer.phone,
          request.items.map((item) => item.bookId),
          tx,
        );

    /* Spending the token above is what makes this customer's copies buyable by
       them: it drops their reservation out of the "spoken for" subquery that
       pricing and the decrement below both read, freeing exactly the copies it
       was holding, for exactly this transaction. Nothing here grants an
       exemption from the stock rules — see InventoryService.decrement. */
    const priced = await this.repriceForOrder(request, tx);

    // Sequential, not Promise.all. These are guarded UPDATEs against rows two
    // concurrent checkouts may share, and issuing them in parallel on one
    // connection buys nothing (postgres-js pipelines a single transaction's
    // statements anyway) while making lock acquisition order depend on
    // scheduling — which is how deadlocks between two carts holding the same
    // two titles in different orders start.
    for (const line of priced.lines) {
      await this.inventoryService.decrement(line.bookId, line.quantity, tx);
    }

    if (priced.coupon) {
      // Re-checks the usage limit atomically and throws COUPON_UNAVAILABLE if
      // the code ran out since pricing. That throw rolls back the decrements
      // above, which is the entire reason this is one transaction.
      await this.couponsService.redeem(priced.coupon.id, tx);
    }

    const orderId = await this.insertOrder(request, priced, idempotencyKey, tx);

    await tx.insert(orderItems).values(
      priced.lines.map((line) => ({
        orderId,
        bookId: line.bookId,
        bookTitleSnapshot: line.title,
        authorNamesSnapshot: line.authors,
        unitPriceCents: line.unitPriceCents,
        quantity: line.quantity,
      })),
    );

    // The first entry in the append-only log. Written here rather than by a
    // trigger or a default, so that the history is complete from the order's
    // first moment — a timeline that starts at the *second* status is a
    // timeline with a hole no later query can fill.
    await tx.insert(orderStatusHistory).values({ orderId, status: "PENDING" });

    /* Close the loop on the invite. This cannot happen up at consumeInvite —
       the order it links to did not exist yet — but it belongs to the same
       transaction, so the entry is CONVERTED with its order id if and only if
       that order commits. Skipping it is what left every invited customer
       stranded in NOTIFIED, indistinguishable from the ones who ignored the
       SMS. */
    if (invite) {
      await this.waitlistInviteService.markConverted(invite.entryId, orderId, tx);
    }

    /* An invite spent without its link is still an invite spent: the hold is
       gone and the copies left with this order, which is as irreversible as
       the token path and is recorded the same way. */
    for (const entry of held) {
      await this.waitlistInviteService.markConverted(entry.entryId, orderId, tx);
    }

    /* Everyone else this order settles: on the list for a book in this basket,
       under this phone number, holding no invite to spend. They are linked but
       deliberately *not* converted — see `WaitlistFulfillmentService`, and the
       column's own comment, for why a manual-payment shop must not treat an
       unpaid order as a sale. The link alone is enough to stop the restock
       texts, which is the immediate harm.

       Last among the waitlist writes so the ids just converted are already
       known, and excluded explicitly rather than trusted to the status filter:
       both statements are in flight in one transaction and this must not
       depend on which of them Postgres applied first. */
    await this.waitlistFulfillmentService.markOrdered(
      request.customer.phone,
      priced.lines.map((line) => line.bookId),
      orderId,
      tx,
      { excludeEntryIds: [...(invite ? [invite.entryId] : []), ...held.map((e) => e.entryId)] },
    );

    return orderId;
  }

  /**
   * Re-price from scratch, and refuse anything the cart page would merely have
   * reported.
   *
   * Same PricingService call `/cart/quote` makes — deliberately, so there is
   * one implementation of the delivery ladder and the discount rules rather
   * than a checkout copy that drifts. What differs is the reading of the
   * result: a quote reports dropped lines so the cart can explain itself, and
   * an order refuses them, because by this point the customer has approved a
   * specific basket for a specific total.
   */
  private async repriceForOrder(request: PlaceOrderRequest, tx: Transaction): Promise<PricedCart> {
    /* Strict tier check, and it has to happen before pricing rather than
       alongside it. The zone id is already checked against the shared list by
       the schema; what it cannot know is whether staff have switched that
       tier off, and pricing would quote it regardless. The throw rolls the
       transaction back like any other refusal. */
    await this.regionsService.requireTier(zoneOf(request).tier, tx);

    /* No `holding` here, unlike the cart quote. `consumeInvite` has already
       spent this customer's token earlier in the transaction, so the copies it
       was reserving are no longer counted against them by the availability
       subquery — discounting them a second time would let one invite buy two
       books' worth of stock. */
    const priced = await this.pricingService.priceCart(
      request.items,
      {
        couponCode: request.couponCode,
        zone: request.customer.zone,
        paymentMethod: request.customer.method,
      },
      tx,
    );

    if (priced.rejected.length > 0) throw new CartNotOrderableError(priced.rejected);

    // A sent code that did not apply. `couponRejection` is only ever set when
    // a code was sent, so this cannot fire for a cart without one.
    if (priced.couponRejection) {
      throw new CouponNotApplicableError(request.couponCode ?? "", priced.couponRejection);
    }

    // Belt and braces: an empty priced cart with no rejections would mean the
    // request passed schema validation with zero items, which `min(1)` forbids.
    if (priced.lines.length === 0) throw new CartNotOrderableError([]);

    return priced;
  }

  /**
   * Insert the order, re-rolling the order number on collision.
   *
   * The retry is scoped to a savepoint (`tx.transaction`) rather than being a
   * plain loop, and that is load-bearing: in Postgres, a constraint violation
   * aborts the *whole* transaction, so a second INSERT on the same handle
   * fails with "current transaction is aborted" no matter how good the new
   * number is. The nested call rolls back only the failed statement.
   */
  private async insertOrder(
    request: PlaceOrderRequest,
    priced: PricedCart,
    idempotencyKey: string,
    tx: Transaction,
  ): Promise<string> {
    const values = orderValuesFrom(request, priced, idempotencyKey);

    for (let attempt = 1; attempt <= ORDER_NUMBER_ATTEMPTS; attempt++) {
      try {
        const orderNumber = generateOrderNumber();

        const [inserted] = await tx.transaction((savepoint) =>
          savepoint
            .insert(orders)
            .values({
              ...values,
              orderNumber,
              /* Set now, before any claim is made, so the first claim and
                 every retry of it share one key. See firstClaimKey in @project-sakura/pay. */
              paymentClaimKey:
                values.paymentMethod === "manual-transfer" && values.transactionId
                  ? firstClaimKey(orderNumber)
                  : null,
            })
            .returning({ id: orders.id }),
        );

        return inserted.id;
      } catch (error) {
        // Only an order-number collision is retryable here. An idempotency-key
        // collision means a concurrent request already placed this order, and
        // re-rolling the number would place it a second time — so it is
        // rethrown for placeOrder's replay handler.
        if (!isUniqueViolationOn(error, ORDER_NUMBER_CONSTRAINT)) throw error;

        this.logger.warn(`Order number collision on attempt ${attempt}`);
      }
    }

    throw new OrderNumberExhaustedError(ORDER_NUMBER_ATTEMPTS);
  }

  /**
   * The trap.
   *
   * postgres-error.mapper.ts turns every 23505 into ALREADY_EXISTS / 409, and
   * that is the right answer for a duplicate coupon code — an admin typed a
   * code that is taken, and the fix is to type another one. It is exactly
   * wrong for this one: a duplicate idempotency key means the customer's order
   * was already placed, most likely by their own retry, and the correct answer
   * is the order, not an error.
   *
   * So the catch has to be here, keyed on the constraint name, and it has to
   * run before the exception reaches the global filter. Keying on the
   * constraint rather than on the bare 23505 matters too: an order insert can
   * violate other unique constraints (the order number, today), and treating
   * those as "already placed" would return a stranger's order.
   *
   * @returns the existing order if this failure was a duplicate submission.
   */
  private async replayOf(error: unknown, idempotencyKey: string): Promise<OrderRow | undefined> {
    if (!isUniqueViolationOn(error, IDEMPOTENCY_CONSTRAINT)) return undefined;

    const existing = await this.findByIdempotencyKey(idempotencyKey);

    // The row must exist — the constraint just told us so — unless the winning
    // transaction has not committed yet, which the read-committed snapshot of
    // *this* query can genuinely miss by a hair. Rethrowing surfaces it as a
    // 409 the client may retry, rather than as a fabricated success.
    if (!existing) {
      this.logger.warn(`Idempotency key ${idempotencyKey} conflicted but no order was readable`);
    }

    return existing;
  }

  /**
   * Refuse a checkout whose transaction ID is already on another live order.
   *
   * This is the half that produces a good error message, not the half that
   * makes the rule true. It reads at READ COMMITTED with no row lock, so two
   * checkouts quoting one receipt can both see it unspent and both proceed —
   * the window is the whole duration of the slower transaction, not an
   * instant. An earlier version of this comment claimed Postgres serialised
   * them; it does not, and building on that claim is how a duplicate reaches
   * the queue looking legitimate.
   *
   * What makes the rule true is `orders_transaction_id_live_unique_idx`, which
   * refuses the second commit outright. This read runs first anyway because it
   * can name the order already holding the receipt, and "already used on
   * NB-40718, track it here" is an answer a customer can act on where a
   * constraint violation is not.
   */
  private async rejectReusedTransactionId(
    request: PlaceOrderRequest,
    tx: Transaction,
  ): Promise<void> {
    const transactionId = request.customer.transactionId;
    const claim = await findTransactionIdClaim(tx, transactionId);

    if (!claim) return;

    this.logger.warn(
      `Checkout rejected: transaction ID already recorded against ${claim.orderNumber}`,
    );

    throw new TransactionIdAlreadyUsedError(transactionId ?? "", claim.orderNumber);
  }

  /**
   * Refuse a cash-on-delivery checkout from a phone that already has a COD
   * order in progress. See open-cod-order.ts for the rule.
   *
   * The lookup alone is not enough. At READ COMMITTED, two checkouts from the
   * same phone (two tabs, a double tap with two different keys) could both
   * find nothing and both insert. So the transaction first takes an advisory
   * lock on the phone. The second checkout waits for the first to commit, and
   * its lookup then sees the order the first one created.
   *
   * The lock is per phone and released at commit or rollback, so it only
   * makes checkouts from one phone wait for each other. Every other checkout
   * runs as before. It is taken before any row lock in the transaction, so it
   * cannot form a deadlock with the stock decrements.
   */
  private async rejectOpenCodOrder(
    request: PlaceOrderRequest,
    idempotencyKey: string,
    tx: Transaction,
  ): Promise<void> {
    if (request.customer.method !== "cash-on-delivery") return;

    const matchKey = phoneMatchKey(request.customer.phone);
    if (!matchKey) return;

    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cod-phone:${matchKey}`}, 0))`);

    const open = await findOpenCodOrder(tx, matchKey, idempotencyKey);
    if (!open) return;

    this.logger.warn(`Checkout rejected: phone already has open COD order ${open.orderNumber}`);

    throw new CodOrderAlreadyOpenError(open.orderNumber);
  }

  /**
   * Spend the invite token this checkout arrived with, and enforce what it
   * reserved.
   *
   * `consume` throws `WaitlistInviteInvalidError` itself when the token is
   * wrong, expired, or already spent — nothing to add here. What this adds is
   * the LOCKED-mode check `WaitlistInviteService.consume`'s own comment
   * documents as the caller's job. An OPEN invite has nothing further to
   * check: the token being spent is the whole requirement.
   *
   * **What LOCKED constrains is the reserved book, not the whole basket.** The
   * order must contain that book, and no more copies of it than were held;
   * every other line is an ordinary purchase and is priced, stocked and
   * refused by the ordinary rules a few lines further down. The rule used to be
   * "one line, that book", and that was the shop refusing money. A customer
   * invited for one title who also wants a title sitting in stock could not
   * have both in one box: the invite refused the second line, and the plain
   * cart refused the *first*, because public availability subtracts every live
   * reservation including the customer's own. Two orders, two delivery fees,
   * two bKash transfers to reconcile by hand — or, more often, one order and a
   * forgotten book.
   *
   * The reserved book must still be present. An invite spent on a basket that
   * does not contain what it reserved would mark the entry CONVERTED against
   * an order for something else, and quietly hand the copies it was holding to
   * nobody — the customer can buy those other books without a token.
   *
   * The reserved quantity is a **ceiling, not an exact match**. Someone who
   * asked for three and now wants two is still ordering the thing they were
   * invited for, and refusing that costs the shop a sale to make a number
   * agree — they would place the smaller order without the invite instead,
   * and the entry would never close as converted. Going the other way is what
   * the reservation exists to prevent: the invite is the shop's promise that
   * this many copies are set aside, and a fourth copy was never part of it.
   * One is the floor because an order for zero books is not an order; the
   * cart schema refuses it before this runs.
   *
   * Copies of the reserved book are summed across lines rather than read off a
   * single one. A cart may name the same book twice — `PricingService` merges
   * duplicates before pricing — and checking only the first line would let
   * `2 + 2` past a ceiling of three.
   *
   * @returns the waitlist entry the token belonged to, so `writeOrder` can
   * stamp the order onto it once the order exists, and the reservation's
   * mode/bookId so it can let the reserved book through pricing and stock
   * even at zero stock.
   */
  private async consumeInvite(
    request: PlaceOrderRequest,
    tx: Transaction,
  ): Promise<{ entryId: string; mode: "LOCKED" | "OPEN"; bookId: string | null }> {
    // Non-null: only called when request.inviteToken is set.
    const reservation = await this.waitlistInviteService.consume(request.inviteToken!, tx);

    if (!reservation) throw new WaitlistInviteInvalidError();

    if (reservation.mode === "LOCKED") {
      const reservedCopies = request.items
        .filter((item) => item.bookId === reservation.bookId)
        .reduce((total, item) => total + item.quantity, 0);

      const matches = reservedCopies >= 1 && reservedCopies <= reservation.quantity;

      if (!matches) {
        throw new WaitlistInviteMismatchError(reservation.bookId ?? "", reservation.quantity);
      }
    }

    return { entryId: reservation.entryId, mode: reservation.mode, bookId: reservation.bookId };
  }

  private async findByIdempotencyKey(key: string): Promise<OrderRow | undefined> {
    return this.findOrder(eq(orders.idempotencyKey, key));
  }

  private async findById(id: string): Promise<OrderRow | undefined> {
    return this.findOrder(eq(orders.id, id));
  }

  /**
   * Always the root db, never the checkout transaction — it reads committed
   * state, and reading an order back through the transaction that is still
   * writing it would show a row that does not exist yet from anyone else's
   * point of view.
   */
  private async findOrder(where: SQL): Promise<OrderRow | undefined> {
    return findOrder(this.dbService.db, where);
  }
}

/** Drizzle names a column-level unique constraint `<table>_<column>_unique`. */
const IDEMPOTENCY_CONSTRAINT = "orders_idempotency_key_unique";
const ORDER_NUMBER_CONSTRAINT = "orders_order_number_unique";

/** The partial unique index on the normalised receipt — see orders' schema. */
const TRANSACTION_ID_CONSTRAINT = "orders_transaction_id_live_unique_idx";

/**
 * The `orders` row a request and its pricing produce, minus the order number.
 *
 * Exported and pure so it can be asserted directly. It was extracted after a
 * silent bug: `checkoutSchema` required the manual-transfer receipt fields,
 * the API validated them, and this object simply never mentioned them — so
 * every bKash order stored no transaction ID and nothing anywhere failed.
 * Buried inside the insert there was no seam to test; out here, "does a
 * collected field reach the row?" is one assertion.
 */
export function orderValuesFrom(
  request: PlaceOrderRequest,
  priced: PricedCart,
  idempotencyKey: string,
) {
  const { customer } = request;
  const zone = zoneOf(request);

  return {
    customerName: customer.fullName,
    /* Optional at checkout; "" is "no email" (the column is NOT NULL). */
    customerEmail: customer.email?.trim() ?? "",
    customerPhone: customer.phone,
    /* Optional at checkout, so an untouched field arrives as "" — stored as
       null, which is what "no second number" means everywhere else. */
    customerSecondaryPhone: customer.secondaryPhone?.trim() || null,
    shippingAddress: {
      address: customer.address,
      /* The zone's district rather than the `city` the form sent: the zone is
         the field that was validated, and this keeps the two from naming
         different places on one parcel. */
      city: zone.city,
      region: TIER_REGION_SLUG[zone.tier],
      zone: zone.id,
      tier: zone.tier,
      parcelWeightGrams: priced.parcelWeightGrams,
      /* The form's own fields, kept unjoined for the courier manifest. Only
         written when the form sent them — see ShippingAddress. */
      ...(customer.upazila ? { upazila: customer.upazila } : {}),
      ...(customer.area ? { area: customer.area } : {}),
      ...(customer.postCode ? { postCode: customer.postCode } : {}),
    },

    subtotalCents: priced.subtotalCents,
    shippingCents: priced.deliveryCents,

    couponId: priced.coupon?.id ?? null,
    discountCodeSnapshot: priced.coupon?.code ?? null,
    discountCents: priced.coupon?.discountCents ?? 0,

    codFeeCents: priced.codFeeCents,
    totalCents: priced.totalCents,

    customerNote: customer.notes ?? null,
    idempotencyKey,
    paymentMethod: customer.method,

    /* Which wallet the transfer moved through. Only a manual transfer has
       one: the form keeps a wallet the customer tapped before switching to
       cash on delivery, and storing it would label a COD order "bKash".
       undefined (a request predating this field) also becomes null. */
    provider: customer.method === "manual-transfer" ? (customer.provider ?? null) : null,

    /* The manual-transfer receipt — the wallet the money came from and the
       transaction ID on the confirmation. Normalised to null rather than
       stored as "" so that "no receipt" is one value, not two: the form posts
       empty strings for these whenever cash on delivery is chosen. */
    senderNumber: senderNumberToStore(customer.senderNumber),
    transactionId: emptyToNull(customer.transactionId),

    /* The COD commitment box. The schema refuses a COD order without it, so
       for COD this is always the moment of placing; null for every other
       method, where there is nothing to promise. */
    codAcknowledgedAt:
      customer.method === "cash-on-delivery" && customer.codAcknowledged === true
        ? new Date()
        : null,
  };
}

/**
 * "" and "   " mean the same thing as absent, and must not become three
 * different stored values.
 *
 * The form posts empty strings for the transfer fields whenever the customer
 * picked cash on delivery — see `checkoutDefaults` — so without this every COD
 * order would carry two empty strings where a null belongs, and any later
 * "was a receipt given?" check would have to know about both.
 */
function emptyToNull(value: string | undefined): string | null {
  return value?.trim() || null;
}

/**
 * The payer's wallet number, stored as `01XXXXXXXXX` — the form the payment
 * gateway compares and staff read against a screenshot. The checkout schema
 * has already refused a manual transfer whose number is not a Bangladeshi
 * mobile; the fallback only keeps whatever else arrives (a COD form's stray
 * value) from being dropped silently.
 */
function senderNumberToStore(value: string | undefined): string | null {
  const typed = emptyToNull(value);
  return typed === null ? null : (normaliseBdPhone(typed) ?? typed);
}

const UNIQUE_VIOLATION = "23505";

/**
 * A 23505 raised by one specific constraint.
 *
 * Deliberately not exported from common/errors: the point of this helper is
 * that catching a unique violation is a *local* decision about one constraint
 * whose meaning the calling service knows. A shared "isDuplicate(error)" would
 * invite exactly the collapse that postgres-error.mapper's blanket 23505 rule
 * already makes tempting.
 */
function isUniqueViolationOn(error: unknown, constraint: string): boolean {
  const cause = toPostgresError(error);

  return cause?.code === UNIQUE_VIOLATION && cause.constraint_name === constraint;
}

/**
 * The order's delivery zone.
 *
 * The schema has already refused an id that is not in the list, so a miss
 * here means a caller skipped validation — a bug, not a customer error, and
 * worth failing loudly rather than pricing for nowhere.
 */
function zoneOf(request: PlaceOrderRequest): ShippingZone {
  const zone = zoneById(request.customer.zone);
  if (!zone) throw new Error(`Unvalidated delivery zone '${request.customer.zone}'`);

  return zone;
}
