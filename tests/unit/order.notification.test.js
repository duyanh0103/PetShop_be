const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const { buildOrderEmail, notifyNewOrder } = require("../../src/modules/order/order.notification");

const ORDER = {
  id: "order-1",
  code: "PS20261122-0001",
  shippingName: "<b>Lan</b>",
  shippingPhone: "0901234567",
  shippingAddress: "12 Lê Lợi, Q1",
  note: 'Giao giờ hành chính "gấp"',
  subtotal: 250000,
  shippingFee: 30000,
  total: 280000,
  items: [{ productName: "Pate & cá", sku: "BOW70_GTD_1", quantity: 2, unitPrice: 125000, lineTotal: 250000 }],
  createdAt: "2026-11-22T07:05:00.000Z",
};

beforeEach(() => {
  delete process.env.RESEND_API_KEY;
  delete process.env.ORDER_NOTIFY_EMAILS;
  delete process.env.MAIL_FROM;
  delete process.env.ADMIN_APP_URL;
});

test("email shows code and total in the subject, Vietnam time, and escapes customer input", () => {
  const { subject, html, text } = buildOrderEmail(ORDER, "https://shop.test");

  assert.equal(subject, "[Cục Meow] Đơn mới PS20261122-0001 · 280.000đ");
  assert.match(html, /14:05/);
  assert.match(html, /&#60;b&#62;Lan&#60;\/b&#62;/);
  assert.doesNotMatch(html, /<b>Lan<\/b>/);
  assert.match(html, /Pate &#38; cá/);
  assert.match(html, /href="https:\/\/shop.test\/admin\/orders\/order-1"/);
  assert.match(text, /Tổng: 280.000đ/);
  assert.match(text, /Phí ship: 30.000đ/);
});

test("email says free shipping and drops the link when no admin URL is set", () => {
  const { html, text } = buildOrderEmail({ ...ORDER, shippingFee: 0, note: null }, undefined);

  assert.match(text, /Phí ship: Miễn phí/);
  assert.doesNotMatch(html, /Xem đơn/);
  assert.doesNotMatch(text, /Ghi chú/);
});

test("notifyNewOrder does nothing when Resend is not configured", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => ({ ok: true }));
  process.env.RESEND_API_KEY = "re_test";

  assert.equal(await notifyNewOrder(ORDER), false);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("notifyNewOrder posts to Resend with every configured recipient", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => ({ ok: true }));
  process.env.RESEND_API_KEY = "re_test";
  process.env.ORDER_NOTIFY_EMAILS = " a@x.com, ,b@x.com ";
  process.env.ADMIN_APP_URL = "https://shop.test/";

  assert.equal(await notifyNewOrder(ORDER), true);
  const [url, init] = fetchMock.mock.calls[0].arguments;
  const body = JSON.parse(init.body);
  assert.equal(url, "https://api.resend.com/emails");
  assert.equal(init.headers.Authorization, "Bearer re_test");
  assert.deepEqual(body.to, ["a@x.com", "b@x.com"]);
  assert.equal(body.from, "Cục Meow <onboarding@resend.dev>");
  assert.match(body.html, /https:\/\/shop.test\/admin\/orders\/order-1/);
});

test("notifyNewOrder logs instead of throwing when Resend fails or is unreachable", async (t) => {
  t.mock.method(console, "error", () => {});
  process.env.RESEND_API_KEY = "re_test";
  process.env.ORDER_NOTIFY_EMAILS = "a@x.com";

  t.mock.method(globalThis, "fetch", async () => ({ ok: false, status: 403, text: async () => "forbidden" }));
  assert.equal(await notifyNewOrder(ORDER), false);

  globalThis.fetch.mock.mockImplementation(async () => {
    throw new Error("timeout");
  });
  assert.equal(await notifyNewOrder(ORDER), false);
  assert.equal(console.error.mock.callCount(), 2);
});
