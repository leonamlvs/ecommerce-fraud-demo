import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";

const origin = new URL(process.env.SHOWCASE_STORE_ORIGIN);
const connection = new URL(process.env.DATABASE_URL);
assert.equal(origin.hostname, "127.0.0.1");
assert.equal(connection.hostname, "127.0.0.1");

async function send(path, { headers, body, method } = {}) {
  const result = await fetch(new URL("/v1/" + path, origin), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { status: result.status, body: await result.json() };
}

test("D04 contends for three units and D05 reuses one checkout intent", async () => {
  const db = new Pool({ connectionString: connection.href });
  try {
    const catalog = await send("catalog");
    assert.equal(catalog.status, 200);
    const [scarce, retry] = catalog.body.items.filter(
      (item) => item.available >= 4,
    );
    assert(scarce && retry);
    // The database belongs exclusively to this disposable showcase run.
    await db.query(
      "UPDATE inventory SET physical=3 WHERE sku_id=$1 AND generation=0",
      [scarce.id],
    );
    const stock = async (sku) =>
      (
        await db.query(
          "SELECT physical,reserved FROM inventory WHERE sku_id=$1 AND generation=0",
          [sku],
        )
      ).rows[0];
    async function prepared(sku) {
      const headers = {
        Authorization: "Bearer " + randomBytes(32).toString("base64url"),
        "Content-Type": "application/json",
      };
      const item = await send("cart/items/" + sku, {
        method: "PUT",
        headers,
        body: { quantity: 1 },
      });
      assert.equal(item.status, 200);
      const preview = await send("cart/checkout-preview", { headers });
      assert.equal(preview.status, 200);
      assert(preview.body.quote);
      const body = {
        cartId: preview.body.cartId,
        shippingAddressId: "synthetic-address-1",
        payment: { method: "CARD", instrumentRef: "synthetic-card-1" },
      };
      const key = randomUUID();
      return (change = {}) =>
        send("orders", {
          method: "POST",
          headers: {
            ...headers,
            "Checkout-Quote": preview.body.quote,
            "Idempotency-Key": key,
          },
          body: { ...body, ...change },
        });
    }
    const unaffected = await stock(retry.id);
    const contenders = await Promise.all(
      Array.from({ length: 10 }, () => prepared(scarce.id)),
    );
    const answers = await Promise.all(contenders.map((place) => place()));
    const winners = answers
      .filter((reply) => reply.status === 201)
      .map((reply) => reply.body.orderId);
    assert.equal(new Set(winners).size, 3);
    assert.equal(
      answers.filter(
        (reply) =>
          reply.status === 409 && reply.body.code === "CHECKOUT_CONFLICT",
      ).length,
      7,
    );
    assert.deepEqual(await stock(scarce.id), { physical: 3, reserved: 3 });
    assert.deepEqual(await stock(retry.id), unaffected);
    const reservations = async (sku) =>
      (
        await db.query(
          "SELECT order_id, quantity FROM reservation WHERE sku_id=$1 AND state='ACTIVE' ORDER BY order_id",
          [sku],
        )
      ).rows;
    const held = await reservations(scarce.id);
    assert.deepEqual(
      held.map((row) => row.order_id),
      winners.sort(),
    );
    assert(held.every((row) => row.quantity === 1));

    const place = await prepared(retry.id);
    const repeated = await Promise.all(
      Array.from({ length: 5 }, () => place()),
    );
    const orderId = repeated[0].body.orderId;
    assert(
      orderId &&
        repeated.every(
          (reply) => reply.status === 201 && reply.body.orderId === orderId,
        ),
    );
    const conflict = await place({
      payment: { method: "CARD", instrumentRef: "synthetic-card-2" },
    });
    assert.deepEqual(conflict, {
      status: 409,
      body: { code: "CHECKOUT_CONFLICT" },
    });
    assert.deepEqual(await reservations(retry.id), [
      { order_id: orderId, quantity: 1 },
    ]);
    const {
      rows: [persisted],
    } = await db.query(
      "SELECT count(*)::int AS deliveries FROM outbox WHERE aggregate_id=$1 AND type='payment.process'",
      [orderId],
    );
    assert.equal(persisted.deliveries, 1);
  } finally {
    await db.end();
  }
});
