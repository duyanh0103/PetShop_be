// Emails the shop when a customer places an order (Sprint 5, docs/01-BA-sprint-5-email-don-moi.md).
const RESEND_URL = "https://api.resend.com/emails";
const SEND_TIMEOUT_MS = 10000;
const DEFAULT_FROM = "Cục Meow <onboarding@resend.dev>";

const money = (value) => `${Number(value).toLocaleString("vi-VN")}đ`;
const shippingText = (fee) => (Number(fee) === 0 ? "Miễn phí" : money(fee));
const vietnamTime = (date) =>
  new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date(date));

// Name, address and note are typed by customers.
const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function readConfig() {
  const apiKey = process.env.RESEND_API_KEY;
  const to = (process.env.ORDER_NOTIFY_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim())
    .filter(Boolean);

  if (!apiKey || to.length === 0) return null;

  return {
    apiKey,
    to,
    from: process.env.MAIL_FROM || DEFAULT_FROM,
    adminUrl: process.env.ADMIN_APP_URL?.replace(/\/+$/, ""),
  };
}

function buildOrderEmail(order, adminUrl) {
  const link = adminUrl ? `${adminUrl}/admin/orders/${order.id}` : null;
  const placedAt = vietnamTime(order.createdAt);
  const subject = `[Cục Meow] Đơn mới ${order.code} · ${money(order.total)}`;

  const cell = 'style="padding:6px 8px;border-bottom:1px solid #eee"';
  const right = 'style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right"';
  const rows = order.items
    .map(
      (item) => `<tr>
        <td ${cell}>${escapeHtml(item.productName)}<br><small style="color:#888">${escapeHtml(item.sku)}</small></td>
        <td ${right}>${item.quantity}</td>
        <td ${right}>${money(item.unitPrice)}</td>
        <td ${right}>${money(item.lineTotal)}</td>
      </tr>`
    )
    .join("");

  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222;max-width:600px">
  <p>Có đơn mới lúc <b>${placedAt}</b>.</p>
  <h2 style="font-size:18px;margin:16px 0 8px">Đơn ${escapeHtml(order.code)}</h2>
  <p style="margin:0 0 4px"><b>Người nhận:</b> ${escapeHtml(order.shippingName)}</p>
  <p style="margin:0 0 4px"><b>SĐT:</b> <a href="tel:${escapeHtml(order.shippingPhone)}">${escapeHtml(order.shippingPhone)}</a></p>
  <p style="margin:0 0 4px"><b>Địa chỉ:</b> ${escapeHtml(order.shippingAddress)}</p>
  ${order.note ? `<p style="margin:0 0 4px"><b>Ghi chú:</b> ${escapeHtml(order.note)}</p>` : ""}
  <p style="margin:0 0 12px"><b>Thanh toán:</b> Thanh toán khi nhận hàng (COD)</p>
  <table style="width:100%;border-collapse:collapse">
    <tr style="background:#f5f5f5">
      <th ${cell} align="left">Sản phẩm</th><th ${right}>SL</th><th ${right}>Đơn giá</th><th ${right}>Thành tiền</th>
    </tr>
    ${rows}
    <tr><td colspan="3" ${right}>Tạm tính</td><td ${right}>${money(order.subtotal)}</td></tr>
    <tr><td colspan="3" ${right}>Phí ship</td><td ${right}>${shippingText(order.shippingFee)}</td></tr>
    <tr><td colspan="3" ${right}><b>Tổng</b></td><td ${right}><b>${money(order.total)}</b></td></tr>
  </table>
  ${link ? `<p style="margin:20px 0"><a href="${escapeHtml(link)}" style="background:#f97316;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Xem đơn</a></p>` : ""}
</div>`;

  const text = [
    `Có đơn mới lúc ${placedAt}.`,
    `Đơn ${order.code}`,
    `Người nhận: ${order.shippingName}`,
    `SĐT: ${order.shippingPhone}`,
    `Địa chỉ: ${order.shippingAddress}`,
    order.note ? `Ghi chú: ${order.note}` : null,
    "Thanh toán: COD",
    "",
    ...order.items.map(
      (item) => `- ${item.productName} (${item.sku}) x${item.quantity}: ${money(item.lineTotal)}`
    ),
    "",
    `Tạm tính: ${money(order.subtotal)}`,
    `Phí ship: ${shippingText(order.shippingFee)}`,
    `Tổng: ${money(order.total)}`,
    link ? `Xem đơn: ${link}` : null,
  ]
    .filter((line) => line !== null)
    .join("\n");

  return { subject, html, text };
}

// Never throws: a mail failure must not fail an order that is already saved.
async function notifyNewOrder(order) {
  const config = readConfig();
  if (!config) return false;

  try {
    const response = await fetch(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: config.from, to: config.to, ...buildOrderEmail(order, config.adminUrl) }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });

    if (!response.ok) {
      console.error(`Order email for ${order.code} failed: ${response.status} ${await response.text()}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error(`Order email for ${order.code} failed:`, error.message);
    return false;
  }
}

module.exports = { buildOrderEmail, notifyNewOrder };
