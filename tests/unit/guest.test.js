const { mock, test } = require("node:test");
const assert = require("node:assert/strict");

const orderRepository = require("../../src/modules/order/order.repository");
const orderNotification = require("../../src/modules/order/order.notification");
const orderService = require("../../src/modules/order/order.service");
const { validateUpdateOrderStatus } = require("../../src/modules/order/order.validation");
const { normalizePhone } = require("../../src/utils/phone");
const { BadRequestError, ConflictError, NotFoundError, TooManyRequestsError } = require("../../src/utils/errors");

mock.method(orderRepository, "findOverdue", async () => []);
mock.method(orderRepository, "countByPhone", async () => 1);

const product = { id: "prod-1", name: "Pate", sku: "X", price: "100000", quantity: 10, imageUrl: null };

const CHECKOUT = {
  shippingName: "Khách",
  shippingPhone: "0901234567",
  shippingAddress: "1 Lê Lợi, Quận 1",
  paymentMethod: "COD",
  items: [{ productId: "prod-1", quantity: 1 }],
  expectedTotal: 130000,
};

function mockCreate(t, { pending = 0 } = {}) {
  t.mock.method(orderRepository, "transaction", (work) => work("tx"));
  t.mock.method(orderRepository, "findSellableProducts", async () => [product]);
  t.mock.method(orderRepository, "nextOrderCode", async () => "PS20261227-0001");
  t.mock.method(orderRepository, "decrementStock", async () => true);
  t.mock.method(orderRepository, "countPending", async () => pending);
  t.mock.method(orderNotification, "notifyNewOrder", async () => true);
  return {
    findUser: t.mock.method(orderRepository, "findUserById", async () => ({ id: "u", isActive: true })),
    createOrder: t.mock.method(orderRepository, "createOrder", async ({ items, ...data }) => ({
      id: "order-1",
      status: "PENDING",
      paymentStatus: "UNPAID",
      createdAt: new Date("2026-12-27T00:00:00Z"),
      ...data,
      items: items.map((item, index) => ({ id: `item-${index}`, ...item })),
    })),
  };
}

const order = (overrides = {}) => ({
  id: "order-1",
  code: "PS20261227-0001",
  status: "PENDING",
  paymentStatus: "UNPAID",
  paymentMethod: "COD",
  shippingPhone: "0901234567",
  subtotal: "100000",
  shippingFee: "30000",
  total: "130000",
  createdAt: new Date("2026-12-27T00:00:00Z"),
  items: [],
  user: null,
  ...overrides,
});

test("normalizePhone keeps Vietnamese mobiles only, in 0xxxxxxxxx form", () => {
  assert.equal(normalizePhone("0901 234 567"), "0901234567");
  assert.equal(normalizePhone("+84 901.234.567"), "0901234567");
  assert.equal(normalizePhone("84901234567"), "0901234567");
  assert.equal(normalizePhone("0281234567"), null); // landline prefix 02
  assert.equal(normalizePhone("090123456"), null);
  assert.equal(normalizePhone(undefined), null);
});

test("a guest order has no account and keeps the client IP", async (t) => {
  const mocks = mockCreate(t);

  const created = await orderService.create(null, CHECKOUT, { clientIp: "1.2.3.4" });

  const data = mocks.createOrder.mock.calls[0].arguments[0];
  assert.equal(data.userId, null);
  assert.equal(data.clientIp, "1.2.3.4");
  assert.equal(mocks.findUser.mock.callCount(), 0);
  assert.equal(created.paymentStatus, "UNPAID");
  assert.equal(created.autoCancelAt.toISOString(), "2026-12-27T12:00:00.000Z");
});

test("a fourth pending order for the same phone or IP is refused", async (t) => {
  const mocks = mockCreate(t, { pending: 3 });

  await assert.rejects(orderService.create(null, CHECKOUT, { clientIp: "1.2.3.4" }), TooManyRequestsError);
  assert.equal(mocks.createOrder.mock.callCount(), 0);
});

test("bank transfer is refused until the shop account is configured", async (t) => {
  mockCreate(t);
  delete process.env.BANK_BIN;

  await assert.rejects(orderService.create(null, { ...CHECKOUT, paymentMethod: "BANK_TRANSFER" }), BadRequestError);
});

test("overdue orders cancel at their real deadline, and a concurrent change is skipped", async (t) => {
  orderService.lastSweep = 0;
  t.mock.method(orderRepository, "findOverdue", async () => [
    { id: "a", status: "PENDING", createdAt: new Date("2026-12-27T00:00:00Z") },
    { id: "b", status: "PENDING", createdAt: new Date("2026-12-27T01:00:00Z") },
  ]);
  t.mock.method(orderRepository, "transaction", (work) => work("tx"));
  t.mock.method(orderRepository, "findItemsWithFlavors", async () => [{ productId: "prod-1", quantity: 2, flavors: [] }]);
  const restock = t.mock.method(orderRepository, "incrementStock", async () => {});
  const transition = t.mock.method(orderRepository, "transitionStatus", async (id) => id === "a");

  await orderService.expireOverdueOrders(new Date("2026-12-28T00:00:00Z"));
  // Throttled: a second call right after reads nothing.
  await orderService.expireOverdueOrders(new Date("2026-12-28T00:00:01Z"));

  assert.equal(transition.mock.callCount(), 2);
  const [, from, to, , data] = transition.mock.calls[0].arguments;
  assert.deepEqual([from, to, data.cancelReason], ["PENDING", "CANCELLED", "Quá hạn xác nhận"]);
  assert.equal(data.cancelledAt.toISOString(), "2026-12-27T12:00:00.000Z");
  assert.equal(restock.mock.callCount(), 1);
});

test("lookup needs code and phone to match, and blocks an IP after 10 misses", async (t) => {
  t.mock.method(orderRepository, "findByCodeAndPhone", async (code, phone) =>
    code === "PS20261227-0001" && phone === "0901234567" ? order() : null
  );
  const ip = "9.9.9.9";

  const found = await orderService.lookupPublic({ code: "PS20261227-0001", phone: "0901234567" }, ip);
  assert.equal(found.code, "PS20261227-0001");

  for (let i = 0; i < 10; i += 1) {
    await assert.rejects(orderService.lookupPublic({ code: "PS20261227-0001", phone: "0999999999" }, ip), NotFoundError);
  }
  await assert.rejects(orderService.lookupPublic({ code: "PS20261227-0001", phone: "0901234567" }, ip), TooManyRequestsError);
});

test("marking a pending order paid confirms it in the same update", async (t) => {
  const update = t.mock.method(orderRepository, "updatePayment", async () => true);

  const paid = await orderService.markPaid(order(), "MANUAL");

  const [, guard, data] = update.mock.calls[0].arguments;
  assert.deepEqual([guard.status, guard.paymentStatus], ["PENDING", "UNPAID"]);
  assert.equal(data.status, "CONFIRMED");
  assert.equal(data.paymentSource, "MANUAL");
  assert.equal(paid.status, "CONFIRMED");
  assert.equal(orderService.toOrderResponse(paid).autoCancelAt, null);
});

test("paid and refund rules", async (t) => {
  t.mock.method(orderRepository, "updatePayment", async () => true);

  await assert.rejects(orderService.markPaid(order({ status: "CANCELLED" }), "MANUAL"), ConflictError);
  await assert.rejects(orderService.markPaid(order({ paymentStatus: "PAID" }), "MANUAL"), ConflictError);
  await assert.rejects(orderService.markRefunded(order({ paymentStatus: "PAID" })), ConflictError);
  const refunded = await orderService.markRefunded(order({ status: "CANCELLED", paymentStatus: "PAID" }));
  assert.equal(refunded.paymentStatus, "REFUNDED");
});

test("completing an unpaid order records the COD payment", async (t) => {
  t.mock.method(orderRepository, "findByIdAdmin", async () => order({ status: "SHIPPING" }));
  t.mock.method(orderRepository, "transaction", (work) => work("tx"));
  const transition = t.mock.method(orderRepository, "transitionStatus", async () => true);

  const completed = await orderService.updateStatusAdmin("order-1", "COMPLETED");

  assert.equal(transition.mock.calls[0].arguments[4].paymentSource, "COD");
  assert.equal(completed.paymentStatus, "PAID");
  assert.equal(completed.customer, null);
});

test("an admin cancel without a reason is rejected", () => {
  let status;
  const res = { status: (code) => ((status = code), res), json: () => res };
  validateUpdateOrderStatus({ body: { status: "CANCELLED" } }, res, () => {});
  assert.equal(status, 400);
});
