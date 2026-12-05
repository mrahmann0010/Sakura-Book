import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openCodOrderPredicate, phoneMatchKeySql } from "../../src/db/open-cod-order.sql";
import { orders } from "../../src/db/schema";
import { CheckoutService } from "../../src/orders/checkout.service";
import { OPEN_COD_STATUSES, phoneMatchKey } from "../../src/orders/open-cod-order";
import { CodOrderAlreadyOpenError } from "../../src/orders/order.errors";

const { findOpenCodOrder } = vi.hoisted(() => ({ findOpenCodOrder: vi.fn() }));

vi.mock("../../src/orders/open-cod-order", async (importActual) => ({
  ...(await importActual<typeof import("../../src/orders/open-cod-order")>()),
  findOpenCodOrder,
}));

/**
 * One open cash-on-delivery order per phone (docs/cod-orders.md).
 *
 * The lookup itself is SQL and was checked against Postgres while it was
 * written: every phone format below gives the same key, the query uses the
 * partial index even on a generic plan, and the advisory lock makes a second
 * same-phone checkout wait for the first and then see its order. These tests
 * pin the parts that can drift without a database: the TypeScript key, the
 * SQL the index was built from, and the service's decision.
 */

describe("phoneMatchKey", () => {
  it.each([
    ["01712345678"],
    ["01712-345678"],
    ["+880 1712 345678"],
    ["8801712345678"],
    ["008801712345678"],
    ["০১৭১২৩৪৫৬৭৮"],
  ])("reduces %s to the national number", (phone) => {
    expect(phoneMatchKey(phone)).toBe("1712345678");
  });

  it("gives up on fewer than ten digits rather than matching unrelated numbers", () => {
    expect(phoneMatchKey("12345")).toBeNull();
    expect(phoneMatchKey("")).toBeNull();
  });
});

describe("the index and the lookup share one definition", () => {
  const dialect = new PgDialect();
  const migrations = join(__dirname, "../../drizzle");
  const migration = readdirSync(migrations)
    .filter((file) => file.endsWith(".sql"))
    .map((file) => readFileSync(join(migrations, file), "utf8"))
    .find((sql) => sql.includes("orders_open_cod_phone_idx"));

  it("blocks on waiting, approved and packing COD orders only", () => {
    expect(OPEN_COD_STATUSES).toEqual(["PENDING", "PAYMENT_CONFIRMED", "PROCESSING"]);
  });

  it("built the migrated index from today's expression and predicate", () => {
    expect(migration).toBeDefined();

    const { sql: predicate } = dialect.sqlToQuery(openCodOrderPredicate);
    expect(migration).toContain(`WHERE ${predicate};`);

    /* Unqualified, the way the index renders a column. The query qualifies
       it ("orders"."customer_phone"), which Postgres treats as the same
       expression. */
    const expression = dialect
      .sqlToQuery(phoneMatchKeySql(orders.customerPhone))
      .sql.replace(`"orders"."customer_phone"`, `"customer_phone"`);
    expect(migration).toContain(`USING btree (${expression})`);
  });
});

describe("CheckoutService refuses a second open COD order", () => {
  /* Just the method under test. The constructor's collaborators play no part
     in this refusal, and building them all would be testing the wiring. */
  function service() {
    const instance = Object.create(CheckoutService.prototype) as CheckoutService;
    Object.assign(instance, { logger: { warn: vi.fn() } });
    return instance as unknown as {
      rejectOpenCodOrder(request: unknown, key: string, tx: unknown): Promise<void>;
    };
  }

  const tx = { execute: vi.fn(async () => undefined) };

  const request = (method: string, phone = "01712-345678") => ({
    items: [],
    customer: { method, phone },
  });

  beforeEach(() => {
    findOpenCodOrder.mockReset();
    tx.execute.mockClear();
  });

  it("names the order the phone already has", async () => {
    findOpenCodOrder.mockResolvedValue({ orderNumber: "NB-40718", status: "PENDING" });

    const refusal = service().rejectOpenCodOrder(request("cash-on-delivery"), "key-1", tx);

    await expect(refusal).rejects.toBeInstanceOf(CodOrderAlreadyOpenError);
    await expect(refusal).rejects.toMatchObject({
      code: "COD_ORDER_ALREADY_OPEN",
      details: { orderNumber: "NB-40718" },
    });
    expect(findOpenCodOrder).toHaveBeenCalledWith(tx, "1712345678", "key-1");
  });

  it("locks the phone before looking, so two checkouts cannot both see nothing", async () => {
    findOpenCodOrder.mockResolvedValue(undefined);

    await service().rejectOpenCodOrder(request("cash-on-delivery"), "key-1", tx);

    expect(tx.execute).toHaveBeenCalledTimes(1);
    expect(tx.execute.mock.invocationCallOrder[0]).toBeLessThan(
      findOpenCodOrder.mock.invocationCallOrder[0]!,
    );
  });

  it("lets the order through when the phone has nothing open", async () => {
    findOpenCodOrder.mockResolvedValue(undefined);

    await expect(
      service().rejectOpenCodOrder(request("cash-on-delivery"), "key-1", tx),
    ).resolves.toBeUndefined();
  });

  it("leaves prepaid checkouts alone", async () => {
    await service().rejectOpenCodOrder(request("manual-transfer"), "key-1", tx);

    expect(tx.execute).not.toHaveBeenCalled();
    expect(findOpenCodOrder).not.toHaveBeenCalled();
  });

  it("skips a phone too short to match on", async () => {
    await service().rejectOpenCodOrder(request("cash-on-delivery", "12345"), "key-1", tx);

    expect(findOpenCodOrder).not.toHaveBeenCalled();
  });
});
