const { mock, test } = require("node:test");
const assert = require("node:assert/strict");

const orderRepository = require("../../src/modules/order/order.repository");
const orderNotification = require("../../src/modules/order/order.notification");
const orderService = require("../../src/modules/order/order.service");
const { availableUnits, mixNote } = require("../../src/utils/comboStock");
const { BadRequestError, ConflictError } = require("../../src/utils/errors");

// S8: these reads run before every order operation; unit tests have no database.
mock.method(orderRepository, "findOverdue", async () => []);
mock.method(orderRepository, "countPending", async () => 0);
mock.method(orderRepository, "countByPhone", async () => 1);

const p = (sku, quantity, extra = {}) => ({
  id: sku,
  sku,
  name: `Snappy ${sku}`,
  price: sku.endsWith("_1") ? "16000" : "190000",
  quantity,
  imageUrl: null,
  flavor: null,
  isActive: true,
  ...extra,
});

// Snappy Tom: 3 flavors, a mix combo 12 and a one-flavor combo 12 (S7).
const catalog = () => [
  p("SNAP70_DUA_1", 5, { flavor: "Dứa" }),
  p("SNAP70_TAO_1", 4, { flavor: "Táo" }),
  p("SNAP70_KIWI_1", 0, { flavor: "Kiwi" }),
  p("SNAP70_MIX_12", 0),
  p("SNAP70_DUA_12", 0),
];

const CHECKOUT = { shippingName: "A", shippingPhone: "0901234567", shippingAddress: "1 Lê Lợi" };

function mockCatalog(t, products = catalog()) {
  t.mock.method(orderRepository, "findSellableProducts", async (ids) => products.filter((x) => ids.includes(x.id)));
  t.mock.method(orderRepository, "findSellableGroupProducts", async () => products);
}

test("combo stock comes from the single packs; legacy combos keep their own", () => {
  const products = catalog();
  const mix = products.find((x) => x.sku === "SNAP70_MIX_12");

  assert.equal(availableUnits(mix, products), 0); // 9 packs < 12
  products[0].quantity = 20;
  assert.equal(availableUnits(mix, products), 2); // 24 packs
  assert.equal(availableUnits(products[4], products), 1); // DUA_12 from 20 Dứa
  assert.equal(availableUnits(p("BOW70_MIX_12", 7), [p("BOW70_MIX_12", 7)]), 7);
});

test("mix note counts in-stock flavors and caps at the pack size", () => {
  assert.equal(mixNote(12, 8), "Mix vị: đủ 8 vị (mỗi vị 1 gói) + 4 gói vị ngẫu nhiên, shop chọn");
  assert.equal(mixNote(4, 6), "Mix 4 vị khác nhau, shop chọn");
});

test("quote checks single packs and the mix combo of a group against one pool", async (t) => {
  const products = catalog();
  products[0].quantity = 10; // 10 Dứa + 4 Táo = 14 packs
  mockCatalog(t, products);

  const ok = await orderService.quote([{ productId: "SNAP70_MIX_12", quantity: 1 }]);
  assert.equal(ok.items[0].status, "OK");
  assert.equal(ok.items[0].mixFlavorCount, 2);
  assert.equal(ok.items[0].mixNote, "Mix vị: đủ 2 vị (mỗi vị 1 gói) + 10 gói vị ngẫu nhiên, shop chọn");

  // 3 Dứa singles leave 11 packs for a combo of 12.
  const short = await orderService.quote([
    { productId: "SNAP70_DUA_1", quantity: 3 },
    { productId: "SNAP70_MIX_12", quantity: 1 },
  ]);
  assert.deepEqual(short.items.map((line) => line.status), ["OK", "INSUFFICIENT"]);
  assert.equal(short.canCheckout, false);
});

test("quote checks a one-flavor combo against its single pack", async (t) => {
  const products = catalog();
  products[0].quantity = 14;
  mockCatalog(t, products);

  const quote = await orderService.quote([
    { productId: "SNAP70_DUA_1", quantity: 3 },
    { productId: "SNAP70_DUA_12", quantity: 1 },
  ]);

  assert.deepEqual(quote.items.map((line) => line.status), ["OK", "INSUFFICIENT"]);
});

function mockCreate(t, products) {
  mockCatalog(t, products);
  t.mock.method(orderRepository, "transaction", (work) => work("tx"));
  t.mock.method(orderRepository, "findUserById", async () => ({ id: "u", isActive: true }));
  t.mock.method(orderRepository, "nextOrderCode", async () => "PS1");
  t.mock.method(orderNotification, "notifyNewOrder", async () => true);
  return {
    decrement: t.mock.method(orderRepository, "decrementStock", async () => true),
    createOrder: t.mock.method(orderRepository, "createOrder", async ({ items, ...data }) => ({
      id: "o1",
      status: "PENDING",
      paymentMethod: "COD",
      ...data,
      items: items.map((item, index) => ({ id: `i${index}`, ...item })),
    })),
  };
}

test("create holds one pack per flavor for a mix combo and the whole pack for a one-flavor combo", async (t) => {
  const products = catalog();
  products[0].quantity = 40; // 12 for the Dứa combo leaves 28 + 4 Táo for 2 mix combos
  const { decrement, createOrder } = mockCreate(t, products);

  await orderService.create("u", {
    ...CHECKOUT,
    items: [
      { productId: "SNAP70_MIX_12", quantity: 2, mixFlavorCount: 2 },
      { productId: "SNAP70_DUA_12", quantity: 1 },
    ],
    expectedTotal: 570000,
  });

  const [mix, fixed] = createOrder.mock.calls[0].arguments[0].items;
  assert.equal(mix.mixNote, "Mix vị: đủ 2 vị (mỗi vị 1 gói) + 10 gói vị ngẫu nhiên, shop chọn");
  assert.equal(mix.flavorsConfirmedAt, null);
  assert.deepEqual(mix.flavors.map((f) => [f.flavorName, f.quantity]), [["Dứa", 2], ["Táo", 2]]);
  assert.equal(fixed.mixNote, null);
  assert.ok(fixed.flavorsConfirmedAt);
  assert.deepEqual(fixed.flavors.map((f) => [f.productId, f.quantity]), [["SNAP70_DUA_1", 12]]);

  // Summed per single pack, in id order; the combo rows themselves are never touched.
  assert.deepEqual(
    decrement.mock.calls.map((call) => call.arguments.slice(0, 2)),
    [["SNAP70_DUA_1", 14], ["SNAP70_TAO_1", 2]]
  );
});

test("create rejects a mix combo whose flavor count changed since the customer looked", async (t) => {
  const products = catalog();
  products[0].quantity = 30;
  const { createOrder } = mockCreate(t, products);

  await assert.rejects(
    () =>
      orderService.create("u", {
        ...CHECKOUT,
        items: [{ productId: "SNAP70_MIX_12", quantity: 1, mixFlavorCount: 3 }],
        expectedTotal: 190000,
      }),
    (error) => error instanceof ConflictError && error.message.includes("đủ 2 vị")
  );
  assert.equal(createOrder.mock.callCount(), 0);
});

const mixItem = (overrides = {}) => ({
  id: "i1",
  productId: "SNAP70_MIX_12",
  sku: "SNAP70_MIX_12",
  quantity: 1,
  unitPrice: 190000,
  lineTotal: 190000,
  mixNote: "Mix vị: đủ 2 vị",
  flavorsConfirmedAt: null,
  flavors: [
    { productId: "SNAP70_DUA_1", flavorName: "Dứa", quantity: 1 },
    { productId: "SNAP70_TAO_1", flavorName: "Táo", quantity: 1 },
  ],
  ...overrides,
});

const orderWith = (status, item = mixItem()) => ({ id: "o1", status, items: [item], user: null });

test("an order with an unsplit mix combo cannot ship", async (t) => {
  t.mock.method(orderRepository, "findByIdAdmin", async () => orderWith("PREPARING"));
  const transition = t.mock.method(orderRepository, "transitionStatus", async () => true);

  await assert.rejects(() => orderService.updateStatusAdmin("o1", "SHIPPING"), /chưa chia vị/);
  assert.equal(transition.mock.callCount(), 0);
});

test("cancel returns a combo's single packs, not the combo row", async (t) => {
  const order = orderWith("CONFIRMED");
  t.mock.method(orderRepository, "transaction", (work) => work("tx"));
  t.mock.method(orderRepository, "findByIdAdmin", async () => order);
  t.mock.method(orderRepository, "findItemsWithFlavors", async () => order.items);
  t.mock.method(orderRepository, "transitionStatus", async () => true);
  const restock = t.mock.method(orderRepository, "incrementStock", async () => ({ count: 1 }));

  await orderService.updateStatusAdmin("o1", "CANCELLED");

  assert.deepEqual(
    restock.mock.calls.map((call) => call.arguments.slice(0, 2)),
    [["SNAP70_DUA_1", 1], ["SNAP70_TAO_1", 1]]
  );
});

function mockSplit(t, order, current = order.items[0].flavors) {
  const products = catalog();
  t.mock.method(orderRepository, "findByIdAdmin", async () => order);
  t.mock.method(orderRepository, "findProductsByIds", async (ids) => products.filter((x) => ids.includes(x.id)));
  t.mock.method(orderRepository, "findGroupSingles", async () => products.filter((x) => x.sku.endsWith("_1")));
  t.mock.method(orderRepository, "transaction", (work) => work("tx"));
  t.mock.method(orderRepository, "touchOrder", async () => true);
  t.mock.method(orderRepository, "findItemFlavors", async () => current);
  return {
    decrement: t.mock.method(orderRepository, "decrementStock", async () => true),
    increment: t.mock.method(orderRepository, "incrementStock", async () => ({ count: 1 })),
    replace: t.mock.method(orderRepository, "replaceItemFlavors", async () => ({})),
  };
}

test("saving a split takes or returns only the difference per flavor", async (t) => {
  const { decrement, increment, replace } = mockSplit(t, orderWith("CONFIRMED"));

  await orderService.saveFlavorsAdmin("o1", "i1", [
    { productId: "SNAP70_DUA_1", quantity: 12 },
    { productId: "SNAP70_TAO_1", quantity: 0 }, // "bé không ăn táo"
  ]);

  assert.deepEqual(decrement.mock.calls.map((call) => call.arguments.slice(0, 2)), [["SNAP70_DUA_1", 11]]);
  assert.deepEqual(increment.mock.calls.map((call) => call.arguments.slice(0, 2)), [["SNAP70_TAO_1", 1]]);
  assert.deepEqual(replace.mock.calls[0].arguments[1], [
    { productId: "SNAP70_DUA_1", flavorName: "Dứa", quantity: 12 },
  ]);
});

test("a split must add up to the combo and use only flavors of its group", async (t) => {
  const { replace } = mockSplit(t, orderWith("CONFIRMED"));

  await assert.rejects(
    () => orderService.saveFlavorsAdmin("o1", "i1", [{ productId: "SNAP70_DUA_1", quantity: 11 }]),
    (error) => error instanceof BadRequestError && error.message.includes("12 gói")
  );
  await assert.rejects(
    () => orderService.saveFlavorsAdmin("o1", "i1", [{ productId: "SNAP70_DUA_12", quantity: 12 }]),
    BadRequestError
  );
  assert.equal(replace.mock.callCount(), 0);
});

test("a shipped order can no longer be split", async (t) => {
  mockSplit(t, orderWith("SHIPPING"));

  await assert.rejects(
    () => orderService.saveFlavorsAdmin("o1", "i1", [{ productId: "SNAP70_DUA_1", quantity: 12 }]),
    ConflictError
  );
});

test("the customer sees the flavors only after staff saved the split", async (t) => {
  t.mock.method(orderRepository, "findOwnedById", async () => orderWith("PENDING"));
  const before = await orderService.getMine("u", "o1");
  assert.deepEqual(before.items[0].flavors, []);

  t.mock.method(orderRepository, "findOwnedById", async () =>
    orderWith("PREPARING", mixItem({ flavorsConfirmedAt: new Date() }))
  );
  const after = await orderService.getMine("u", "o1");
  assert.equal(after.items[0].flavors.length, 2);
});
