import type { CartQuoteRejection } from "@sakura/contracts";
import { BusinessRuleError, ConflictError } from "../common/errors";
import { ORDER_STATUS_TRANSITIONS, type OrderStatus } from "./order-status.machine";

/**
 * A status change the lifecycle does not permit.
 *
 * A BusinessRuleError (422), not a ConflictError (409), and the distinction is
 * the one domain.error.ts draws: retrying will fail identically forever.
 * "Cancel a delivered order" is not a race that resolves — it is an answer of
 * no. The allowed set travels in details so an admin UI can grey out the
 * buttons rather than discovering the rule by trial.
 */
export class InvalidStatusTransitionError extends BusinessRuleError {
  readonly code = "INVALID_STATUS_TRANSITION";

  constructor(orderId: string, from: OrderStatus, to: OrderStatus) {
    super(`Order ${orderId} cannot move from ${from} to ${to}`, {
      orderId,
      from,
      to,
      allowed: ORDER_STATUS_TRANSITIONS[from],
    });
  }
}

/**
 * The order could not be placed because one or more lines are not orderable.
 *
 * The cart endpoint reports the same rejections in a 200 body, because there
 * the customer is still shopping and a dropped line is information. Here it is
 * a refusal: the customer pressed Place Order for a basket that included
 * something we cannot sell them, and quietly shipping the rest would be
 * charging them for an order they did not agree to.
 *
 * A BusinessRuleError (422) rather than a conflict even when the reason is
 * OUT_OF_STOCK, and the distinction is between *this* request and the stock
 * race at decrement time. A book that was already at zero when the cart was
 * priced will still be at zero on an identical retry; the request has to
 * change. OutOfStockError — thrown from InventoryService.decrement, and a 409 —
 * is the genuinely transient one, where the last copy went to someone else
 * mid-transaction.
 *
 * The rejections travel in details verbatim so the cart page can mark the
 * offending rows without a second round trip.
 */
export class CartNotOrderableError extends BusinessRuleError {
  readonly code = "CART_NOT_ORDERABLE";

  constructor(rejected: CartQuoteRejection[]) {
    super(`${rejected.length} cart line(s) cannot be ordered`, { rejected });
  }
}

/**
 * A discount code was sent with the order and does not apply.
 *
 * Refusing rather than dropping it, because the customer was shown a discounted
 * total on the checkout page and charging them the undiscounted one without
 * saying so is the worst available outcome. `reason` is the same
 * CouponRejectionReason the cart renders beside the input, so the client
 * already has a message for it.
 */
export class CouponNotApplicableError extends BusinessRuleError {
  readonly code = "COUPON_NOT_APPLICABLE";

  constructor(code: string, reason: string) {
    super(`Coupon '${code}' does not apply to this order: ${reason}`, { code, reason });
  }
}

/**
 * The transaction ID on this order is already attached to another one.
 *
 * A BusinessRuleError (422) rather than a conflict, and the distinction is the
 * usual one: retrying changes nothing, because the receipt genuinely belongs
 * to an order that already exists. The customer has to send a new payment, or
 * stop trying to place a second order against the old one.
 *
 * `claimedBy` carries the order number that holds the receipt, because the
 * most likely reader is not an attacker but a customer who believes their
 * first order failed — telling them where their money already went resolves
 * the situation, where a bare refusal starts a support conversation.
 */
export class TransactionIdAlreadyUsedError extends BusinessRuleError {
  readonly code = "TRANSACTION_ID_ALREADY_USED";

  constructor(transactionId: string, claimedBy: string) {
    super(`Transaction ID '${transactionId}' is already recorded against order ${claimedBy}`, {
      transactionId,
      claimedBy,
    });
  }
}

/**
 * A LOCKED waitlist invite was redeemed for a basket that does not honour what
 * it reserved.
 *
 * A BusinessRuleError (422): the invite holds a number of copies of one book,
 * and a basket that leaves that book out or asks for more of it than were held
 * is not a race that a retry resolves — it is the wrong request.
 * `WaitlistInviteInvalidError` (404) covers the token itself being
 * wrong/expired/spent; this is the one case where the token is good but what
 * it was spent on isn't.
 *
 * Only the reserved book is at issue. Other titles in the same basket are
 * ordinary purchases, refused (if at all) by the ordinary stock rules — see
 * CheckoutService.consumeInvite for why an invite order is allowed to carry
 * them, and why the reservation is a ceiling rather than an exact figure.
 */
export class WaitlistInviteMismatchError extends BusinessRuleError {
  readonly code = "WAITLIST_INVITE_MISMATCH";

  constructor(bookId: string, maxQuantity: number) {
    super(
      `This invite holds up to ${maxQuantity} ${
        maxQuantity === 1 ? "copy" : "copies"
      } of one book (${bookId}), and the order must include it`,
      { bookId, maxQuantity },
    );
  }
}

/**
 * A cash-on-delivery checkout from a phone that already has a COD order in
 * progress (waiting for approval, approved, or being packed).
 *
 * A BusinessRuleError (422): retrying won't help until that order ships or is
 * cancelled. `orderNumber` is sent because the person reading this is almost
 * always a customer who thinks the first order didn't go through, and telling
 * them which order they already have answers that.
 */
export class CodOrderAlreadyOpenError extends BusinessRuleError {
  readonly code = "COD_ORDER_ALREADY_OPEN";

  constructor(orderNumber: string) {
    super(`This phone already has cash-on-delivery order ${orderNumber} in progress`, {
      orderNumber,
    });
  }
}

/**
 * An order number could not be minted in ORDER_NUMBER_ATTEMPTS draws.
 *
 * Retryable in principle, hence a conflict — but in practice this means the
 * number space is too full for its size and the format needs widening, which
 * is why it is a distinct code rather than folded into a generic 409. Nobody
 * should ever see it; if it appears in the logs it is a capacity signal.
 */
export class OrderNumberExhaustedError extends ConflictError {
  readonly code = "ORDER_NUMBER_UNAVAILABLE";

  constructor(attempts: number) {
    super(`Could not allocate a unique order number in ${attempts} attempts`, {
      attempts,
      retryable: true,
    });
  }
}
