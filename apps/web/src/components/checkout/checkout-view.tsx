"use client";

import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { useForm, useWatch, type FieldErrors } from "react-hook-form";
import { useTranslation } from "react-i18next";
import type { CartItem, Order } from "@sakura/contracts";

import { StockShortageNotice } from "@/components/cart/stock-shortage-notice";
import {
  CollapsibleOrderRecap,
  EmptyState,
  OrderRecap,
  SummaryRow,
  type RecapLine,
} from "@/components/domain";
import { CheckoutProgress, PageHeader, RailLayout, Shell, StickyBar } from "@/components/layout";
import { OrderPlaced } from "@/components/orders/order-placed";
import { Button, LinkButton, Notice, Skeleton, Toast } from "@/components/ui";
import { useCart } from "@/hooks/use-cart";
import { useCartStepEvent } from "@/hooks/use-cart-step-event";
import type { Locale } from "@/i18n/settings";
import { trackPurchase } from "@/lib/analytics";
import { ApiError } from "@/lib/api/client";
import { placeOrder as placeOrderRequest } from "@/lib/api/orders";
import {
  checkoutDefaults,
  checkoutSchema,
  type CheckoutValues,
  type AcceptedPaymentMethod,
} from "@/lib/checkout";
import { summaryLines } from "@/lib/cart";
import {
  mergeShortages,
  shortagesFromCart,
  shortagesFromError,
  type StockShortage,
} from "@/lib/stock-shortage";
import { formatMoney, intlLocale } from "@/lib/money";
import { routes } from "@/lib/routes";
import { cn } from "@/lib/utils";
import { button } from "@/lib/variants";

import { CheckoutItems } from "./checkout-items";
import { BookPicker } from "./book-picker";
import { CouponField } from "./coupon-field";
import { OpenCodOrderNotice, openCodOrderNumberOf } from "./open-cod-order-notice";
import { PaymentSection } from "./payment-section";
import {
  PaymentVerificationModal,
  type PaymentVerificationStatus,
} from "./payment-verification-modal";
import { waitForPayment } from "./wait-for-payment";
import { ShippingFields } from "./shipping-fields";
import { localizedZodResolver } from "@/lib/localized-resolver";

/* --------------------------------------------------------------------------
   The checkout page's one job: say where the books go and how they are paid
   for.

   Buy Now skips /cart and lands here, so the delivery step also carries the
   books with a quantity stepper (CheckoutItems) — otherwise nobody arriving
   that way could order more than one copy. The payment step does not: by
   then the total may already have been sent, and it must not move under the
   shopper. The rail and the mobile recap stay read-only summaries.
   -------------------------------------------------------------------------- */

export function CheckoutView({
  locale,
  prefill,
  inviteToken,
  allowCoupon = false,
}: {
  locale: Locale;
  /**
   * Contact fields to seed the form with — an OPEN waitlist invite's
   * customer details, so far the only source of these. The cart stays the
   * shopper's own; only these three fields are known ahead of time.
   */
  prefill?: Partial<Pick<CheckoutValues, "fullName" | "email" | "phone">>;
  /**
   * Set only when this checkout came from an OPEN waitlist invite link —
   * sent with the order so WaitlistInviteService.consume() spends it
   * atomically with the order that used it. Absent for an ordinary cart
   * checkout, which has no invite to spend.
   */
  inviteToken?: string;
  /**
   * TEMPORARY: set only by the coupon link (/checkout/coupon). Shows the
   * coupon box, and picks books in a sheet on this page instead of sending
   * the customer to the catalog. /checkout leaves it off, unchanged.
   */
  allowCoupon?: boolean;
}) {
  const { t } = useTranslation();
  const path = routes(locale);

  /* TEMPORARY coupon mode — the coupon link only. Adds the coupon box and
     the in-page book picker; everything else is the regular checkout. */
  const couponMode = allowCoupon;
  /* The coupon checkout's book picker. Books are chosen here rather than in
     the catalog, so the customer never leaves the page that has the box. */
  const [pickerOpen, setPickerOpen] = useState(false);

  /* The code the shopper last applied, accepted or not — sent with every
     quote so the server says whether it applies. Whether it *did* is read off
     the quote (`cart.coupon`), never from here. */
  const [appliedCode, setAppliedCode] = useState<string | null>(null);

  const [placedOrder, setPlacedOrder] = useState<{ order: Order; email: string } | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  /* Held apart from `submitError` because this one refusal has somewhere to
     send the shopper. The order number is the whole point: the usual cause of
     a reused transaction ID is not fraud but someone who believes their first
     order failed, and the useful answer is a link to it rather than a
     sentence saying no. */
  const [reusedForOrder, setReusedForOrder] = useState<string | null>(null);
  /* Same idea for cash on delivery: the open COD order this phone already
     has, which is why a second one was refused. */
  const [openCodOrder, setOpenCodOrder] = useState<string | null>(null);
  /* What the order endpoint refused for want of stock, pinned to the cart it
     refused. The quote is requoted straight after and normally says the same
     thing on its own; this covers the round-trip before it lands, and the
     race where the quote still sees copies the decrement could not take. Any
     edit to the cart produces a new `entries` array, which retires it — the
     shopper has answered it, and the next attempt will say if they have not. */
  const [refusal, setRefusal] = useState<{
    entries: CartItem[];
    shortages: StockShortage[];
  } | null>(null);
  const queryClient = useQueryClient();
  const [verification, setVerification] = useState<PaymentVerificationStatus | null>(null);
  /* Holds the just-placed order between the modal resolving and the shopper
     clicking "See order info" — the modal's result is the only thing on
     screen until then, so the confirmation page and the cart clear wait for
     that click rather than firing themselves. */
  const [pendingOrder, setPendingOrder] = useState<{ order: Order; email: string } | null>(null);

  const [step, setStep] = useState<"delivery" | "payment">("delivery");

  /* A missed field is currently silent where it matters most: "Next" simply
     does not advance, and the error it set may be off-screen on a phone. The
     toast names what is missing so the shopper is not left tapping a button
     that appears dead. Local to this page rather than an app-wide host —
     Toast is presentational by design, and checkout is the only caller. */
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(timer);
  }, [toast]);

  const {
    control,
    register,
    handleSubmit,
    setValue,
    trigger,
    formState: { errors, isSubmitting, isSubmitted, isValid },
  } = useForm<CheckoutValues>({
    resolver: localizedZodResolver<CheckoutValues>(checkoutSchema, t),
    defaultValues: { ...checkoutDefaults, ...prefill },
    mode: "onBlur",
  });

  /* Only the delivery fields. `city` and `region` are not among them: the
     server derives both from `zone`, so `zone` is the one that has to pass. */
  const deliveryFields = ["fullName", "email", "phone", "zone", "address"] as const;

  /* Which form field each name points at on screen. `zone` is never typed as
     such — the area picker writes it — so the toast
     names the control the shopper has to touch, not the schema field behind
     it, which they would look for and never find. */
  const fieldLabels: Partial<Record<keyof CheckoutValues, string>> = {
    fullName: t("checkout.shipping.fullName"),
    email: t("checkout.shipping.email"),
    phone: t("checkout.shipping.phone"),
    address: t("checkout.shipping.address"),
    zone: t("checkout.shipping.zone"),
    provider: t("checkout.payment.mobileMoneyLegend"),
    senderNumber: t("checkout.payment.senderNumber"),
    transactionId: t("checkout.payment.transactionId"),
    codAcknowledged: t("checkout.payment.codAckLabel"),
  };

  function missingToast(names: readonly (keyof CheckoutValues)[]) {
    const labels = names.map((name) => fieldLabels[name] ?? name);
    if (labels.length === 0) return;
    /* Intl rather than join(", ") — the separator and the final conjunction
       differ per locale, and this string is read in three. */
    const list = new Intl.ListFormat(intlLocale(locale), {
      style: "long",
      type: "conjunction",
    }).format(labels);
    setToast(t("checkout.missing", { fields: list }));
  }

  async function goToPayment() {
    /* Stock first: an order with a short line cannot be placed, and the
       payment step is where the shopper sends the money for it. Better they
       fix the quantity here than pay for three and be refused. */
    if (shortages.length > 0) {
      setToast(t("cart.stock.blocked"));
      return;
    }

    /* Validated one field at a time rather than as an array: `trigger(fields)`
       answers only whether all of them passed, and the toast has to name the
       ones that did not. Reading `errors` straight after would race the
       formState update this same call triggers. */
    const results = await Promise.all(
      deliveryFields.map(async (name) => [name, await trigger(name)] as const),
    );
    const missing = results.filter(([, ok]) => !ok).map(([name]) => name);

    if (missing.length === 0) {
      setToast(null);
      setStep("payment");
      return;
    }

    missingToast(missing);
  }

  /* The submit's failure path. react-hook-form hands the errors straight in,
     so unlike goToPayment there is nothing to re-derive. */
  function onInvalid(formErrors: FieldErrors<CheckoutValues>) {
    missingToast(Object.keys(formErrors) as (keyof CheckoutValues)[]);
  }

  /* useWatch rather than `watch()`: watch returns a fresh function each render,
     which opts the whole component out of the React Compiler's memoisation. */
  const method = useWatch({ control, name: "method" }) as AcceptedPaymentMethod;
  /* The delivery zone picked in the address form, "" until one is. Postage
     is quoted for it only once it exists — before that the quote carries the
     flat placeholder rate, which the rail labels as pending. */
  const zone = useWatch({ control, name: "zone" });
  const zoneChosen = Boolean(zone);
  /* COD joins the quote so its charge lands in the total the customer sees,
     ticks and is charged. */
  const cart = useCart(
    zone || undefined,
    (couponMode && appliedCode) || undefined,
    method === "cash-on-delivery",
  );

  /* Whether this visit has had books in it. Set during render rather than in
     an effect (React's pattern for deriving from changing data), so the very
     render that empties the cart already knows it was emptied *here*. That is
     what tells "arrived with nothing" (the empty page) apart from "removed the
     last book" — where the checkout stays mounted, so the typed address and
     the area pickers' own state are all still there for Undo. */
  const [hadItems, setHadItems] = useState(false);
  if (!hadItems && !cart.isEmpty) setHadItems(true);
  const emptied = cart.isEmpty && hadItems;

  /* The book just removed, for a few seconds of Undo. Any book can be
     removed now, the last one included, so a slip has to cost one tap. */
  const [undo, setUndo] = useState<{ bookId: string; quantity: number; title: string } | null>(
    null,
  );

  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(null), 6000);
    return () => clearTimeout(timer);
  }, [undo]);

  function removeLine(bookId: string) {
    /* Read before the dispatch: afterwards the entry is gone. */
    const entry = cart.entries.find((candidate) => candidate.bookId === bookId);
    const line = cart.lines.find((candidate) => candidate.book.id === bookId);
    cart.remove(bookId);
    if (entry) setUndo({ bookId, quantity: entry.quantity, title: line?.book.title ?? "" });
  }

  function undoRemove() {
    if (!undo) return;
    /* Skipped if the book is already back (re-added from the picker in the
       meantime): adding again would double it rather than restore it. */
    if (!cart.entries.some((entry) => entry.bookId === undo.bookId)) {
      cart.add(undo.bookId, undo.quantity);
    }
    setUndo(null);
  }

  useCartStepEvent("begin_checkout", cart);

  const shortages = mergeShortages(
    shortagesFromCart(cart.lines, cart.rejected, cart.entries),
    refusal?.entries === cart.entries ? refusal.shortages : [],
  );

  async function placeOrder(values: CheckoutValues) {
    setSubmitError(null);
    setReusedForOrder(null);
    setOpenCodOrder(null);

    if (shortages.length > 0) {
      setStep("delivery");
      setToast(t("cart.stock.blocked"));
      return;
    }

    /* The "checking your payment" modal is for a transfer the shopper has
       already sent. A COD order has nothing to check — it goes straight to the
       thank-you screen, which tells them how to confirm it. */
    const cod = values.method === "cash-on-delivery";
    if (!cod) setVerification("verifying");

    try {
      const order = await placeOrderRequest(
        {
          items: cart.entries,
          customer: values,
          ...(inviteToken ? { inviteToken } : {}),
          /* Only a code the quote actually applied. A refused one is left
             off, so the order goes through at the price on screen rather
             than being refused for a code the shopper was already told
             does not apply. */
          ...(couponMode && cart.coupon ? { couponCode: cart.coupon.code } : {}),
        },
        crypto.randomUUID(),
      );

      /* Revenue is reported here, from the order the API returned, and not
         from `cart` — the server re-prices every order regardless of what the
         browser sent, so its totals are the money and the cart's are a guess.
         Sent the moment the order exists rather than once the payment check
         below settles: the sale is made either way, and anyone who closes the
         tab on the modal would otherwise never be counted. `trackPurchase` is
         idempotent per order number, so a retry or a re-render cannot sell
         the same order twice. */
      trackPurchase(order);

      if (cod) {
        setPlacedOrder({ order, email: values.email ?? "" });
        cart.clear();
        return;
      }

      /* The server claims the payment once inside the request — a
         manual-transfer order comes back PAYMENT_CONFIRMED when the claim
         succeeded, and PENDING when the gateway had not seen the receipt yet.
         There is no background retry, so that answer is final and the modal
         resolves on it straight away. See waitForPayment. */
      const settled = await waitForPayment(order);

      setPendingOrder({ order: settled, email: values.email ?? "" });
      setVerification(settled.status === "PAYMENT_CONFIRMED" ? "verified" : "unverified");
    } catch (err) {
      setVerification(null);

      /* Out of stock: back to the step that has the stepper, with the short
         lines named and a one-tap fix each. The quote is refetched so the
         counts on screen are the ones that just refused the order rather
         than the ones from when the page loaded. */
      const refused = shortagesFromError(err, cart.lines, cart.entries);
      if (refused) {
        setRefusal({ entries: cart.entries, shortages: refused });
        setStep("delivery");
        void queryClient.invalidateQueries({ queryKey: ["cart-quote"] });
        return;
      }

      /* The code ran out or was switched off between the quote and the
         order. Back to the step with the coupon box; the requote will show
         why it no longer applies, and the shopper can remove it and go on. */
      if (
        err instanceof ApiError &&
        (err.code === "COUPON_UNAVAILABLE" || err.code === "COUPON_NOT_APPLICABLE")
      ) {
        setStep("delivery");
        setToast(t("checkout.coupon.changed"));
        void queryClient.invalidateQueries({ queryKey: ["cart-quote"] });
        return;
      }

      /* A reused transaction ID has its own copy and a link. Everything else
         gets the generic sentence: the server's message is staff-facing
         English with internal ids in it, and the shopper reads in Bengali. */
      const claimedBy = reusedOrderNumberOf(err);
      const openOrder = openCodOrderNumberOf(err);

      setReusedForOrder(claimedBy);
      setOpenCodOrder(openOrder);
      setSubmitError(claimedBy || openOrder ? null : t("checkout.submitError"));
    }
  }

  function seeOrder() {
    if (!pendingOrder) return;
    setVerification(null);
    setPlacedOrder(pendingOrder);
    setPendingOrder(null);
    cart.clear();
  }

  /* Rendered beside every state below, always as the second child of a
     fragment, so React keeps the same sheet mounted while the page behind it
     moves from empty to priced — adding the first book must not close it. */
  const picker = couponMode ? (
    <BookPicker
      open={pickerOpen}
      onClose={() => setPickerOpen(false)}
      entries={cart.entries}
      money={intlLocale(locale)}
      onAdd={(bookId, item) => cart.add(bookId, 1, item)}
    />
  ) : null;
  const withPicker = (node: ReactNode) => (
    <>
      {node}
      {picker}
    </>
  );

  /* Not while the picker is open: the first book added starts the first
     quote, and swapping the page for a skeleton then would unmount the sheet
     the customer is still choosing from. The empty state stays up instead. */
  if (!cart.hydrated || (cart.quoting && !pickerOpen)) return withPicker(<CheckoutSkeleton />);

  /* The order is in. The cart is now empty by design, so this state has to be
     checked before the empty-cart guard below or placing an order would bounce
     the shopper straight to "there is nothing to check out". */
  if (placedOrder) {
    return <OrderPlaced order={placedOrder.order} email={placedOrder.email} locale={locale} />;
  }

  /* The empty page's message and its way forward — shown on its own when the
     checkout is opened with nothing in the cart, and in place of the form
     when the last book is removed here. */
  const emptyState = (
    <>
      {/* `description` interpolates no count: this copy talks about the empty
          cart, not about the shelf, and every locale's string for it is
          count-free. It was being handed the old hardcoded `titlesInStock`
          regardless, which went nowhere. */}
      {/* Coupon mode is usually opened with an empty cart — the link was
          sent before anything was chosen — so it says what to do next
          rather than that something is missing. */}
      <EmptyState
        className="mt-10"
        eyebrow={t("checkout.empty.eyebrow")}
        title={couponMode ? t("checkout.coupon.emptyTitle") : t("checkout.empty.title")}
        description={
          couponMode ? t("checkout.coupon.emptyDescription") : t("checkout.empty.description")
        }
        action={
          couponMode ? (
            <Button type="button" onClick={() => setPickerOpen(true)}>
              {t("checkout.coupon.chooseBooks")}
            </Button>
          ) : (
            <LinkButton href={path.catalog}>{t("checkout.empty.action")}</LinkButton>
          )
        }
      />
    </>
  );

  if (cart.isEmpty && !hadItems) {
    return withPicker(
      <Shell className="py-14 lg:py-20">
        <PageHeader size="lg" title={t("checkout.title")} />
        {emptyState}
      </Shell>,
    );
  }

  /* One BCP 47 tag for every amount on the page. Derived once so a row
     cannot end up formatted for a different locale than the total below it. */
  const money = intlLocale(locale);

  /* Delivery is priced per zone and parcel weight. Until a zone is picked the
     quote is still carrying the flat placeholder rate, so the rail says so
     instead of showing a figure the shopper would read as final — and the
     total, which cannot be known without it, waits with it.

     `cart.priced` is the other half: picking a zone starts a requote, and
     until it lands `keepPreviousData` is still serving the zone-less quote —
     the flat rate, now rendered as fact because a zone *has* been chosen. If
     that requote fails it is served indefinitely. So the figure waits for the
     quote that actually priced this zone, not merely for the zone to be
     picked. */
  const deliveryKnown = zoneChosen && cart.priced;

  const rows = summaryLines(
    cart,
    {
      subtotal: (count) => t("cart.summary.subtotal", { count }),
      delivery: t("cart.summary.delivery"),
      deliveryFree:
        cart.freeDeliveryThreshold === null
          ? null
          : t("cart.summary.deliveryFree", {
              threshold: formatMoney(cart.freeDeliveryThreshold, money),
            }),
      deliveryUnknown: deliveryKnown ? undefined : t("cart.summary.deliveryPending"),
      codFee: t("cart.summary.codFee"),
      discount:
        couponMode && cart.coupon
          ? t("checkout.coupon.summaryRow", { code: cart.coupon.code })
          : undefined,
    },
    money,
  );

  const total = deliveryKnown ? formatMoney(cart.total, money) : t("cart.summary.totalPending");

  const recapLines: RecapLine[] = cart.lines.map((line) => ({
    book: line.book,
    quantity: line.quantity,
    amount: formatMoney(line.lineTotal, money),
  }));

  const editCart = (
    <Link href={path.cart} className="text-clay hover:text-clay-deep">
      {t("checkout.recap.edit")}
    </Link>
  );

  /* One primary action node, placed in the form on desktop and in the docked
     bar on mobile. `form="checkout"` lets the mobile copy live outside the
     <form> and still submit it. On the delivery step this is "Next" (advances
     local step state, no submit); on the payment step it becomes the one real
     submit button for the whole order. */
  const primaryAction =
    step === "delivery" ? (
      <Button type="button" block onClick={goToPayment}>
        {t("checkout.next")}
      </Button>
    ) : (
      <Button
        type="submit"
        form="checkout"
        block
        loading={isSubmitting}
        loadingLabel={t("checkout.placing")}
      >
        {deliveryKnown ? t("checkout.placeWithTotal", { total }) : t("checkout.place")}
      </Button>
    );

  return withPicker(
    <>
      <Shell className="py-10 lg:py-16">
        {/* The last book was removed here. The empty message takes the
            form's place, and the form is hidden rather than unmounted: Undo,
            or a book added back, returns it exactly as it was left. */}
        {emptied ? (
          <div>
            <PageHeader size="lg" title={t("checkout.title")} />
            {emptyState}
          </div>
        ) : null}

        <div className={emptied ? "hidden" : undefined}>
          <CheckoutProgress
            label={t("checkout.steps.label")}
            current={1}
            steps={[
              { id: "cart", label: t("checkout.steps.cart"), href: path.cart },
              { id: "checkout", label: t("checkout.steps.checkout") },
              { id: "confirmation", label: t("checkout.steps.confirmation") },
            ]}
          />

          {/* Mobile keeps the recap collapsed above the form: the form is the job
            here, and the recap is reassurance the shopper asks for. */}
          <CollapsibleOrderRecap
            className="mt-6 lg:hidden"
            summaryLabel={t("checkout.recap.mobile", { count: cart.itemCount })}
            totalValue={total}
          >
            <div className="flex flex-col gap-3.5">
              {recapLines.map((line) => (
                <SummaryRow
                  key={line.book.id}
                  label={`${line.book.title} × ${line.quantity}`}
                  value={line.amount}
                />
              ))}
              {rows.map((row) => (
                <SummaryRow key={row.key} label={row.label} value={row.value} tone={row.tone} />
              ))}
              <SummaryRow tone="total" label={t("cart.summary.total")} value={total} />
              <p className="text-13 mt-2">{editCart}</p>
            </div>
          </CollapsibleOrderRecap>

          <RailLayout
            className="mt-10"
            stickyRail
            rail={
              <OrderRecap
                className="hidden lg:block"
                title={t("checkout.recap.title")}
                editAction={editCart}
                lines={recapLines}
                rows={rows}
                totalLabel={t("cart.summary.total")}
                totalValue={total}
              />
            }
          >
            <PageHeader size="md" title={t("checkout.title")} />

            {/* One way back to the shelf, not a shelf of its own. Buy Now lands
              here, so a shopper who wants a second book needs a route to the
              catalog that is not the browser's back button — this is it, and
              choosing there rather than from a strip of three means the whole
              catalog is on offer.

              Delivery step only, for the reason CheckoutItems is: by the
              payment step the total may already have been sent through bKash,
              and nothing there may move it.

              `soft` rather than `secondary`: a clay border and a clay label on
              a tint fill, so it registers on the way past instead of reading
              as the page's own hairlines. Not `primary` — filled clay belongs
              to "Next", and two solid slabs on one screen would make the way
              out of checkout compete with the way through it. */}
            {couponMode && step === "delivery" ? (
              <button
                type="button"
                onClick={() => setPickerOpen(true)}
                className={cn(
                  button({ variant: "soft", size: "md", block: true }),
                  "mt-6 justify-between",
                )}
              >
                {t("checkout.coupon.addMore")}
                <span aria-hidden="true">+</span>
              </button>
            ) : step === "delivery" ? (
              <Link
                href={path.catalog}
                className={cn(
                  button({ variant: "soft", size: "md", block: true }),
                  "mt-6 justify-between",
                )}
              >
                {t("checkout.browseMore")}
                <span aria-hidden="true">&rarr;</span>
              </Link>
            ) : null}

            <form
              id="checkout"
              noValidate
              onSubmit={handleSubmit(placeOrder, onInvalid)}
              className="mt-9 flex flex-col gap-10"
            >
              {/* Above the books, on either step. A refusal sends the shopper
                back to delivery, but a requote can also land mid-payment —
                there the buttons are the only quantity control. */}
              <StockShortageNotice
                shortages={shortages}
                onReduce={cart.setQuantity}
                onRemove={removeLine}
              />

              {step === "delivery" ? (
                <CheckoutItems
                  lines={cart.lines}
                  money={money}
                  onQuantityChange={cart.setQuantity}
                  onRemove={removeLine}
                />
              ) : null}

              {/* Delivery step only, like the stepper above it: by the payment
                step the total may already have been sent, and nothing there
                may move it. */}
              {couponMode && step === "delivery" ? (
                <CouponField
                  appliedCode={appliedCode}
                  coupon={cart.coupon}
                  rejection={cart.couponRejection}
                  /* Not while a failed quote sits there: `priced` stays false
                   until a quote succeeds, and the page already says the
                   price could not be checked. */
                  checking={appliedCode !== null && !cart.priced && !cart.quoteFailed}
                  money={money}
                  onApply={setAppliedCode}
                  onRemove={() => setAppliedCode(null)}
                />
              ) : null}

              <div className={step === "delivery" ? undefined : "hidden"}>
                <ShippingFields register={register} errors={errors} setValue={setValue} />
              </div>

              {step === "payment" ? (
                <>
                  <button
                    type="button"
                    onClick={() => setStep("delivery")}
                    className="text-caption text-secondary hover:text-ink -mt-6 underline underline-offset-2"
                  >
                    {t("checkout.back")}
                  </button>

                  <PaymentSection
                    register={register}
                    setValue={setValue}
                    errors={errors}
                    method={method}
                    codFeeNote={
                      deliveryKnown && cart.codFeeIfCod > 0
                        ? t("checkout.payment.codFeeNote")
                        : undefined
                    }
                    amount={total}
                    breakdown={rows.map((row) => (
                      <SummaryRow
                        key={row.key}
                        label={row.label}
                        value={row.value}
                        tone={row.tone}
                      />
                    ))}
                    onMethodChange={(next) =>
                      setValue("method", next, { shouldValidate: true, shouldDirty: true })
                    }
                  />
                </>
              ) : null}

              {/* Errors are already stated under each field; this only points at
                them, and only once a submit has actually failed. */}
              {isSubmitted && !isValid ? (
                <Notice tone="error">{t("checkout.errorSummary")}</Notice>
              ) : null}

              {/* A quote that could not be taken is shown here rather than left
                silent. The alternative is what it replaces: the rail keeps
                displaying the last total it managed to get, the customer reads
                it as the price, and the first sign anything is wrong is the
                order being refused — on the step where they were paying. */}
              {cart.quoteFailed ? <Notice tone="error">{t("checkout.quoteFailed")}</Notice> : null}
              {submitError ? <Notice tone="error">{submitError}</Notice> : null}

              {/* The lead carries the state, the body says what it means, and
                the link is the way out — this refusal is the one where the
                shopper most likely already has what they came for. */}
              {reusedForOrder ? (
                <Notice tone="error" lead={t("checkout.transactionIdReusedLead")}>
                  {t("checkout.transactionIdReused", { orderNumber: reusedForOrder })}{" "}
                  <Link
                    href={path.order(reusedForOrder)}
                    className="text-clay hover:text-clay-deep font-semibold"
                  >
                    {t("checkout.transactionIdReusedTrack")}
                  </Link>
                </Notice>
              ) : null}

              {openCodOrder ? (
                <OpenCodOrderNotice
                  orderNumber={openCodOrder}
                  orderHref={path.order(openCodOrder)}
                />
              ) : null}

              <div className="hidden lg:block">
                {primaryAction}
                {step === "payment" ? (
                  <p className="text-caption text-secondary mt-2.5">{t("checkout.reassurance")}</p>
                ) : null}
              </div>
            </form>
          </RailLayout>
        </div>
      </Shell>

      {emptied ? null : (
        <StickyBar
          /* One row: step and total on the left, the action on the right. The
             breakdown folds behind the total — the payment step already prints
             it beside the transfer fields — and the figure appears only once a
             zone prices delivery; before that it would read "—". */
          step={step === "delivery" ? t("checkout.stepDelivery") : t("checkout.stepPayment")}
          label={deliveryKnown ? t("cart.summary.total") : undefined}
          value={deliveryKnown ? total : undefined}
          breakdown={
            deliveryKnown
              ? rows.map((row) => (
                  <SummaryRow key={row.key} label={row.label} value={row.value} tone={row.tone} />
                ))
              : undefined
          }
          breakdownToggle={t("checkout.barDetails")}
          action={primaryAction}
        />
      )}

      {/* Above the docked bar rather than under it: the bar is the thing the
          shopper just tapped, and a message hidden behind it would be the
          same silence this replaces. */}
      {toast || undo ? (
        <div
          className={cn(
            "pointer-events-none fixed inset-x-0 bottom-0 z-40 lg:pb-8",
            /* No docked bar to clear once the cart is emptied. */
            emptied ? "pb-8" : "pb-28",
          )}
        >
          <div className="shell flex flex-col items-center gap-2">
            {toast ? (
              <Toast className="max-w-measure pointer-events-auto shadow-lg">{toast}</Toast>
            ) : null}
            {undo ? (
              <Toast className="max-w-measure pointer-events-auto shadow-lg">
                {t("checkout.removed", { title: undo.title })}{" "}
                <button
                  type="button"
                  onClick={undoRemove}
                  className="ml-2 font-semibold underline underline-offset-2"
                >
                  {t("checkout.undo")}
                </button>
              </Toast>
            ) : null}
          </div>
        </div>
      ) : null}

      <PaymentVerificationModal status={verification} onSeeOrder={seeOrder} />
    </>,
  );
}

/**
 * The order number holding this transaction ID, if that is why the checkout
 * was refused. Null for every other failure.
 *
 * Both halves are checked — the code *and* a usable order number in details —
 * because the copy this drives is built around linking to that order. A
 * TRANSACTION_ID_ALREADY_USED that somehow arrived without one would render a
 * sentence with a hole in it and a link to nowhere; falling back to the
 * server's own message is worse English but honest.
 */
function reusedOrderNumberOf(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.code !== "TRANSACTION_ID_ALREADY_USED") return null;

  const claimedBy = error.body?.details?.claimedBy;

  return typeof claimedBy === "string" && claimedBy ? claimedBy : null;
}

function CheckoutSkeleton() {
  return (
    <Shell className="py-10 lg:py-16" aria-busy="true">
      <Skeleton className="h-4 w-64" />
      <RailLayout className="mt-10" rail={<Skeleton className="rounded-container h-80" />}>
        <Skeleton className="h-10 w-48" />
        <div className="mt-9 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          {Array.from({ length: 6 }, (_, field) => (
            <Skeleton key={field} index={field} className="h-16" />
          ))}
        </div>
      </RailLayout>
    </Shell>
  );
}
