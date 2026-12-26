const { z } = require("zod");

const { normalizePhone } = require("../../utils/phone");

const phoneSchema = z
  .string({ error: "Vui lòng nhập số điện thoại" })
  .transform((value, ctx) => {
    const phone = normalizePhone(value);
    if (!phone) ctx.addIssue({ code: "custom", message: "Số điện thoại di động không hợp lệ" });
    return phone ?? z.NEVER;
  });

const itemsSchema = z
  .array(
    z.object({
      productId: z.string({ error: "Thiếu mã sản phẩm" }).trim().min(1, "Thiếu mã sản phẩm"),
      quantity: z
        .number({ error: "Số lượng không hợp lệ" })
        .int("Số lượng không hợp lệ")
        .min(1, "Số lượng phải từ 1 trở lên")
        .max(999, "Số lượng không được vượt quá 999"),
      // Combo mix: how many flavors the customer saw in the note (S7-2 AC4).
      mixFlavorCount: z.number().int().min(0).optional(),
    }),
    { error: "Giỏ hàng không hợp lệ" }
  )
  .min(1, "Giỏ hàng đang trống")
  .max(50, "Giỏ hàng không được quá 50 sản phẩm");

const quoteSchema = z.object({ items: itemsSchema });

const createOrderSchema = z.object({
  shippingName: z
    .string({ error: "Vui lòng nhập họ tên người nhận" })
    .trim()
    .min(1, "Vui lòng nhập họ tên người nhận")
    .max(100, "Họ tên không được vượt quá 100 ký tự"),
  shippingPhone: phoneSchema,
  shippingAddress: z
    .string({ error: "Vui lòng nhập địa chỉ giao hàng" })
    .trim()
    .min(5, "Địa chỉ phải có ít nhất 5 ký tự")
    .max(500, "Địa chỉ không được vượt quá 500 ký tự"),
  note: z
    .string()
    .trim()
    .max(500, "Ghi chú không được vượt quá 500 ký tự")
    .optional()
    .transform((value) => value || undefined),
  paymentMethod: z.enum(["COD", "BANK_TRANSFER"], { error: "Phương thức thanh toán không hợp lệ" }).optional().default("COD"),
  // Honeypot (S8-1 AC4): hidden from people, so only bots fill it.
  website: z.string().max(0, "Dữ liệu không hợp lệ").optional(),
  items: itemsSchema,
  expectedTotal: z.number({ error: "Thiếu tổng tiền đơn hàng" }).min(0, "Tổng tiền không hợp lệ"),
});

const lookupSchema = z.object({
  code: z.string({ error: "Vui lòng nhập mã đơn" }).trim().toUpperCase().min(1, "Vui lòng nhập mã đơn").max(30),
  phone: phoneSchema,
});

const listOrderSchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(10),
});

const ORDER_STATUSES = ["PENDING", "CONFIRMED", "PREPARING", "SHIPPING", "COMPLETED", "CANCELLED"];
const PAYMENT_STATUSES = ["UNPAID", "PAID", "REFUNDED"];

const dateFilter = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Ngày không hợp lệ")
  .optional();

const listAdminOrderSchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(10),
  status: z.enum(ORDER_STATUSES, { error: "Trạng thái không hợp lệ" }).optional(),
  from: dateFilter,
  to: dateFilter,
  search: z.string().trim().optional(),
  needsFlavorSplit: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value === "true"),
  paymentStatus: z.enum(PAYMENT_STATUSES, { error: "Trạng thái thanh toán không hợp lệ" }).optional(),
});

// S8-4: an admin cancel always says why.
const updateStatusSchema = z
  .object({
    status: z.enum(ORDER_STATUSES, { error: "Trạng thái không hợp lệ" }),
    cancelReason: z.string().trim().max(200, "Lý do không được vượt quá 200 ký tự").optional(),
  })
  .refine((body) => body.status !== "CANCELLED" || body.cancelReason, {
    message: "Vui lòng chọn lý do huỷ",
    path: ["cancelReason"],
  });

const updatePaymentSchema = z.object({
  paymentStatus: z.enum(["PAID", "REFUNDED"], { error: "Trạng thái thanh toán không hợp lệ" }),
});

const saveFlavorsSchema = z.object({
  flavors: z
    .array(
      z.object({
        productId: z.string({ error: "Thiếu mã vị" }).trim().min(1, "Thiếu mã vị"),
        quantity: z.number({ error: "Số gói không hợp lệ" }).int("Số gói không hợp lệ").min(0, "Số gói không được âm"),
      }),
      { error: "Bảng chia vị không hợp lệ" }
    )
    .max(100)
    .refine((flavors) => new Set(flavors.map((flavor) => flavor.productId)).size === flavors.length, {
      message: "Mỗi vị chỉ được nhập một lần",
    }),
});

function validate(schema, source, target) {
  return (req, res, next) => {
    const result = schema.safeParse(req[source]);

    if (!result.success) {
      return res.status(400).json({
        message: "Dữ liệu không hợp lệ",
        errors: result.error.flatten().fieldErrors,
      });
    }

    // Express 5's req.query is getter-only; see product.validation.js.
    req[target] = result.data;
    next();
  };
}

module.exports = {
  validateQuote: validate(quoteSchema, "body", "body"),
  validateCreateOrder: validate(createOrderSchema, "body", "body"),
  validateListOrder: validate(listOrderSchema, "query", "validatedQuery"),
  validateListAdminOrder: validate(listAdminOrderSchema, "query", "validatedQuery"),
  validateUpdateOrderStatus: validate(updateStatusSchema, "body", "body"),
  validateUpdatePayment: validate(updatePaymentSchema, "body", "body"),
  validateLookup: validate(lookupSchema, "body", "body"),
  validateSaveFlavors: validate(saveFlavorsSchema, "body", "body"),
};
