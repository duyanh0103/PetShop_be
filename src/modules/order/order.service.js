const { Prisma } = require("@prisma/client");

const orderRepository = require("./order.repository");
const orderNotification = require("./order.notification");
const {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  TooManyRequestsError,
} = require("../../utils/errors");
const { bankTransferConfig } = require("../../utils/bankTransfer");
const {
  availableUnits,
  comboSources,
  flavorName,
  mixFlavorCount,
  mixNote,
} = require("../../utils/comboStock");
const { parseSku } = require("../../utils/skuGroup");

const { Decimal } = Prisma;

const LINE_STATUS = {
  OK: "OK",
  INSUFFICIENT: "INSUFFICIENT",
  UNAVAILABLE: "UNAVAILABLE",
};

const ORDER_STATUS = {
  PENDING: "PENDING",
  CONFIRMED: "CONFIRMED",
  PREPARING: "PREPARING",
  SHIPPING: "SHIPPING",
  COMPLETED: "COMPLETED",
  CANCELLED: "CANCELLED",
};

const ALLOWED_TRANSITIONS = {
  PENDING: [ORDER_STATUS.CONFIRMED, ORDER_STATUS.CANCELLED],
  CONFIRMED: [ORDER_STATUS.PREPARING, ORDER_STATUS.CANCELLED],
  PREPARING: [ORDER_STATUS.SHIPPING, ORDER_STATUS.CANCELLED],
  SHIPPING: [ORDER_STATUS.COMPLETED],
  COMPLETED: [],
  CANCELLED: [],
};

const PAYMENT_STATUS = { UNPAID: "UNPAID", PAID: "PAID", REFUNDED: "REFUNDED" };

const MAX_PENDING_ORDERS = 3;
const LOOKUP_MAX_FAILS = 10;
const LOOKUP_WINDOW_MS = 15 * 60 * 1000;
const EXPIRE_SWEEP_MS = 30 * 1000;

const confirmHours = () => Number(process.env.ORDER_CONFIRM_HOURS ?? 12);

// When an unpaid PENDING order cancels itself (S8-3); null when it never will.
function autoCancelAt(order) {
  if (order.status !== ORDER_STATUS.PENDING || order.paymentStatus === PAYMENT_STATUS.PAID) return null;
  return new Date(new Date(order.createdAt).getTime() + confirmHours() * 3600 * 1000);
}

// Before shipping, staff may still split combo flavors (S7-3 AC5).
const SPLITTABLE_STATUSES = [ORDER_STATUS.PENDING, ORDER_STATUS.CONFIRMED, ORDER_STATUS.PREPARING];

const needsFlavorSplit = (item) => Boolean(item.mixNote) && !item.flavorsConfirmedAt;

// Sums quantities per product id, sorted so concurrent transactions lock rows in the same order.
function sumById(entries) {
  const totals = new Map();
  for (const { id, quantity } of entries) totals.set(id, (totals.get(id) ?? 0) + quantity);
  return [...totals].sort(([a], [b]) => a.localeCompare(b));
}

function getShippingConfig() {
  return {
    fee: new Decimal(process.env.SHIPPING_FEE ?? 30000),
    freeThreshold: new Decimal(process.env.FREE_SHIPPING_THRESHOLD ?? 500000),
  };
}

// The same product can be sent twice (e.g. two stale tabs); treat it as one line.
function mergeItems(items) {
  const merged = new Map();

  for (const { productId, quantity, mixFlavorCount } of items) {
    const line = merged.get(productId) ?? { productId, quantity: 0 };
    line.quantity += quantity;
    if (mixFlavorCount !== undefined) line.mixFlavorCount = mixFlavorCount;
    merged.set(productId, line);
  }

  return [...merged.values()];
}

// Takes stock for one line from `remaining`, all or nothing.
function take(remaining, needs) {
  if (!needs.every(({ id, quantity }) => remaining.get(id) >= quantity)) return false;
  for (const { id, quantity } of needs) remaining.set(id, remaining.get(id) - quantity);
  return true;
}

// Plans every line against one shared stock pool, so a single pack and a combo of
// the same flavor are checked together (S7-2 AC1). Fixed lines (own stock, one-flavor
// combos) go first; mix combos then share what is left of their group.
function planLines(items, products) {
  const productById = new Map(products.map((product) => [product.id, product]));
  const remaining = new Map(products.map((product) => [product.id, Math.max(product.quantity, 0)]));

  const lines = items.map((item) => {
    const product = productById.get(item.productId);
    const available = product ? availableUnits(product, products) : 0;
    const unitPrice = product ? new Decimal(product.price) : new Decimal(0);
    const combo = product ? comboSources(product, products) : null;

    const line = {
      ...item,
      product: product ?? null,
      available,
      unitPrice,
      combo,
      takes: [],
      flavors: [],
      status: LINE_STATUS.UNAVAILABLE,
      lineTotal: new Decimal(0),
    };

    if (!product || available === 0) return line;

    line.status = LINE_STATUS.OK;
    line.lineTotal = unitPrice.times(item.quantity);

    if (combo?.mix) {
      line.mixFlavorCountNow = mixFlavorCount(combo);
      line.mixNote = mixNote(combo.packSize, line.mixFlavorCountNow);
    } else if (combo) {
      const [single] = combo.singles;
      line.takes = [{ id: single.id, quantity: combo.packSize * item.quantity }];
      line.flavors = [{ productId: single.id, flavorName: flavorName(single), quantity: combo.packSize * item.quantity }];
    } else {
      line.takes = [{ id: product.id, quantity: item.quantity }];
    }

    return line;
  });

  for (const line of lines) {
    if (line.status === LINE_STATUS.OK && !line.combo?.mix && !take(remaining, line.takes)) {
      line.status = LINE_STATUS.INSUFFICIENT;
    }
  }

  for (const line of lines) {
    if (line.status !== LINE_STATUS.OK || !line.combo?.mix) continue;

    const { singles, packSize } = line.combo;
    const need = packSize * line.quantity;
    const pool = singles.reduce((sum, single) => sum + remaining.get(single.id), 0);

    if (pool < need) {
      line.status = LINE_STATUS.INSUFFICIENT;
      continue;
    }

    // Draft split (S7-2 AC2): up to one pack per combo of each in-stock flavor, taken
    // from stock now. The random rest is only counted here; staff take it when splitting.
    let left = need;
    for (const single of singles) {
      const quantity = Math.min(line.quantity, remaining.get(single.id), left);
      if (quantity === 0) continue;
      line.takes.push({ id: single.id, quantity });
      line.flavors.push({ productId: single.id, flavorName: flavorName(single), quantity });
      remaining.set(single.id, remaining.get(single.id) - quantity);
      left -= quantity;
    }
    for (const single of singles) {
      const quantity = Math.min(remaining.get(single.id), left);
      remaining.set(single.id, remaining.get(single.id) - quantity);
      left -= quantity;
    }
  }

  return lines;
}

// Single source of pricing: the cart, checkout and order creation all use it.
function buildQuote(items, products) {
  const lines = planLines(items, products);

  const subtotal = lines.reduce((sum, line) => sum.plus(line.lineTotal), new Decimal(0));
  const { fee, freeThreshold } = getShippingConfig();
  const shippingFee = subtotal.isZero() || subtotal.gte(freeThreshold) ? new Decimal(0) : fee;

  return {
    lines,
    subtotal,
    shippingFee,
    total: subtotal.plus(shippingFee),
    freeShippingThreshold: freeThreshold,
    canCheckout: lines.length > 0 && lines.every((line) => line.status === LINE_STATUS.OK),
  };
}

class OrderService {
  constructor() {
    this.lastSweep = 0;
    // shortcut: in-memory, so it resets on restart and is per instance; move to the DB if Render runs more than one.
    this.lookupFails = new Map();
  }

  // Render free sleeps, so there is no cron: overdue orders are cancelled right before
  // anything reads orders or stock (S8 BA "Tự huỷ 12 giờ"). cancelledAt is the real
  // deadline, not the sweep time. Throttled; a 30s-late restock is harmless.
  async expireOverdueOrders(now = new Date()) {
    if (now.getTime() - this.lastSweep < EXPIRE_SWEEP_MS) return;
    this.lastSweep = now.getTime();

    const overdue = await orderRepository.findOverdue(new Date(now.getTime() - confirmHours() * 3600 * 1000));

    for (const order of overdue) {
      try {
        await this.applyStatusChange(order, ORDER_STATUS.CANCELLED, {
          cancelReason: "Quá hạn xác nhận",
          cancelledAt: autoCancelAt({ ...order, paymentStatus: PAYMENT_STATUS.UNPAID }),
        });
      } catch (error) {
        // Confirmed or cancelled by someone a moment ago: nothing to expire.
        if (!(error instanceof ConflictError)) throw error;
      }
    }
  }

  async quote(items) {
    await this.expireOverdueOrders();
    const merged = mergeItems(items);
    const products = await this.loadSellable(merged.map((item) => item.productId));

    return this.toQuoteResponse(buildQuote(merged, products));
  }

  // Line products plus the single packs their combos draw from.
  async loadSellable(productIds) {
    const products = await orderRepository.findSellableProducts(productIds);
    const groupCodes = [
      ...new Set(
        products
          .map((product) => parseSku(product.sku))
          .filter((parsed) => parsed && parsed.packSize > 1)
          .map((parsed) => parsed.groupCode)
      ),
    ];

    if (!groupCodes.length) return products;

    const groupProducts = await orderRepository.findSellableGroupProducts(groupCodes);
    return [...new Map([...products, ...groupProducts].map((product) => [product.id, product])).values()];
  }

  // userId is null for a guest (S8-1).
  async create(userId, { items, expectedTotal, website: _honeypot, ...shipping }, { clientIp } = {}) {
    const merged = mergeItems(items);

    // Checks run outside the transaction: nothing is locked yet, and the
    // conditional decrement below re-checks stock under the row lock anyway.
    if (userId) {
      const user = await orderRepository.findUserById(userId);

      if (!user || !user.isActive) {
        throw new ForbiddenError("Tài khoản đã bị khoá");
      }
    }

    if (shipping.paymentMethod === "BANK_TRANSFER" && !bankTransferConfig()) {
      throw new BadRequestError("Shop chưa nhận chuyển khoản, vui lòng chọn thanh toán khi nhận hàng");
    }

    await this.expireOverdueOrders();

    // S8-1 AC3. shortcut: count-then-insert, so two orders sent at the same instant can make it 4.
    if ((await orderRepository.countPending({ shippingPhone: shipping.shippingPhone, clientIp })) >= MAX_PENDING_ORDERS) {
      throw new TooManyRequestsError(
        "Bạn đang có 3 đơn chờ xác nhận. Shop sẽ liên hệ sớm, hoặc gọi shop để được hỗ trợ."
      );
    }

    const products = await this.loadSellable(merged.map((item) => item.productId));
    const quote = buildQuote(merged, products);

    if (!quote.canCheckout) {
      const names = quote.lines
        .filter((line) => line.status !== LINE_STATUS.OK)
        .map((line) => line.product?.name)
        .filter(Boolean);

      throw new ConflictError(
        names.length
          ? `Sản phẩm không đủ hàng: ${names.join(", ")}`
          : "Có sản phẩm trong giỏ không còn được bán"
      );
    }

    // S7-2 AC4: the mix note changed since the customer saw it.
    const changedMix = quote.lines.find(
      (line) => line.mixNote && line.mixFlavorCount !== undefined && line.mixFlavorCount !== line.mixFlavorCountNow
    );

    if (changedMix) {
      throw new ConflictError(`${changedMix.product.name}: ${changedMix.mixNote}. Vui lòng kiểm tra lại đơn hàng`);
    }

    if (!quote.total.equals(expectedTotal)) {
      throw new ConflictError("Giá sản phẩm đã thay đổi, vui lòng kiểm tra lại đơn hàng");
    }

    const code = await orderRepository.nextOrderCode();
    const now = new Date();
    const productName = new Map(products.map((product) => [product.id, product.name]));

    const order = await orderRepository.transaction(async (tx) => {
      const created = await orderRepository.createOrder(
        {
          code,
          userId: userId ?? null,
          clientIp: clientIp ?? null,
          ...shipping,
          subtotal: quote.subtotal,
          shippingFee: quote.shippingFee,
          total: quote.total,
          items: quote.lines.map((line) => ({
            productId: line.productId,
            productName: line.product.name,
            sku: line.product.sku,
            imageUrl: line.product.imageUrl,
            unitPrice: line.unitPrice,
            quantity: line.quantity,
            lineTotal: line.lineTotal,
            mixNote: line.mixNote ?? null,
            // A one-flavor combo has nothing left to split.
            flavorsConfirmedAt: line.combo && !line.combo.mix ? now : null,
            flavors: line.flavors,
          })),
        },
        tx
      );

      // Last step on purpose: buyers of the same product wait on these row
      // locks until commit, so they must be held as briefly as possible.
      for (const [productId, quantity] of sumById(quote.lines.flatMap((line) => line.takes))) {
        const decremented = await orderRepository.decrementStock(productId, quantity, tx);

        if (!decremented) {
          throw new ConflictError(`Sản phẩm không đủ hàng: ${productName.get(productId)}`);
        }
      }

      return created;
    });

    const response = this.toOrderResponse(order);
    // Not awaited: the customer gets their 201 without waiting on the mail provider.
    orderNotification.notifyNewOrder(response);
    return response;
  }

  async listMine(userId, { page, limit }) {
    await this.expireOverdueOrders();
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      orderRepository.findManyByUser({ userId, skip, take: limit }),
      orderRepository.countByUser(userId),
    ]);

    return {
      items: items.map((order) => this.toOrderResponse(order)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  async getMine(userId, id) {
    await this.expireOverdueOrders();
    const order = await orderRepository.findOwnedById(id, userId);

    if (!order) {
      throw new NotFoundError("Không tìm thấy đơn hàng");
    }

    return this.toOrderResponse(order);
  }

  async cancelMine(userId, id) {
    const existing = await orderRepository.findOwnedById(id, userId);

    if (!existing) {
      throw new NotFoundError("Không tìm thấy đơn hàng");
    }

    if (existing.status !== ORDER_STATUS.PENDING) {
      throw new ConflictError("Chỉ huỷ được đơn hàng đang chờ xác nhận");
    }

    return this.toOrderResponse(
      await this.applyStatusChange(existing, ORDER_STATUS.CANCELLED, { cancelReason: "Khách huỷ" })
    );
  }

  // S8-2: a guest finds an order by code + phone. Both must match, and a miss on
  // either gives the same answer, so codes (sequential) cannot be probed.
  async lookup({ code, phone }, clientIp, now = Date.now()) {
    const key = clientIp ?? "unknown";
    const fails = this.lookupFails.get(key);
    if (fails && fails.resetAt <= now) this.lookupFails.delete(key);

    if ((this.lookupFails.get(key)?.count ?? 0) >= LOOKUP_MAX_FAILS) {
      throw new TooManyRequestsError("Bạn tra cứu sai quá nhiều lần, vui lòng thử lại sau 15 phút");
    }

    await this.expireOverdueOrders();
    const order = await orderRepository.findByCodeAndPhone(code, phone);

    if (!order) {
      const entry = this.lookupFails.get(key) ?? { count: 0, resetAt: now + LOOKUP_WINDOW_MS };
      this.lookupFails.set(key, { ...entry, count: entry.count + 1 });
      throw new NotFoundError("Không tìm thấy đơn hàng");
    }

    return order;
  }

  async lookupPublic(query, clientIp) {
    return this.toOrderResponse(await this.lookup(query, clientIp));
  }

  async cancelByLookup(query, clientIp) {
    const existing = await this.lookup(query, clientIp);

    if (existing.status !== ORDER_STATUS.PENDING) {
      throw new ConflictError("Chỉ huỷ được đơn hàng đang chờ xác nhận");
    }

    return this.toOrderResponse(
      await this.applyStatusChange(existing, ORDER_STATUS.CANCELLED, { cancelReason: "Khách huỷ" })
    );
  }

  async listAdmin({ page, limit, ...filters }) {
    await this.expireOverdueOrders();
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      orderRepository.findManyAdmin({ ...filters, skip, take: limit }),
      orderRepository.countAdmin(filters),
    ]);

    return {
      items: items.map((order) => this.toAdminOrderResponse(order)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  async getAdmin(id) {
    await this.expireOverdueOrders();
    const order = await orderRepository.findByIdAdmin(id);

    if (!order) {
      throw new NotFoundError("Không tìm thấy đơn hàng");
    }

    const [flavorOptions, phoneOrderCount] = await Promise.all([
      this.loadFlavorOptions(order),
      orderRepository.countByPhone(order.shippingPhone),
    ]);

    return { ...this.toAdminOrderResponse(order, flavorOptions), phoneOrderCount };
  }

  // Per mix line: every single pack of its group, so staff can pick flavors (S7-3 AC1).
  async loadFlavorOptions(order) {
    const mixItems = order.items.filter((item) => item.mixNote && parseSku(item.sku));
    if (!mixItems.length) return {};

    const groupCodes = [...new Set(mixItems.map((item) => parseSku(item.sku).groupCode))];
    const products = await orderRepository.findGroupSingles(groupCodes);

    return Object.fromEntries(
      mixItems.map((item) => {
        const { groupCode } = parseSku(item.sku);
        const options = products
          .filter((product) => parseSku(product.sku)?.groupCode === groupCode)
          .map((product) => ({
            productId: product.id,
            sku: product.sku,
            flavorName: flavorName(product),
            stock: product.quantity,
            isActive: product.isActive,
          }));
        return [item.id, options];
      })
    );
  }

  async saveFlavorsAdmin(orderId, itemId, flavors) {
    const order = await orderRepository.findByIdAdmin(orderId);
    const item = order?.items.find((orderItem) => orderItem.id === itemId);
    const parsed = item && parseSku(item.sku);

    if (!item || !item.mixNote || !parsed) {
      throw new NotFoundError("Không tìm thấy dòng combo mix");
    }

    if (!SPLITTABLE_STATUSES.includes(order.status)) {
      throw new ConflictError("Chỉ chia vị được khi đơn chưa giao");
    }

    const wanted = flavors.filter((flavor) => flavor.quantity > 0);
    const need = parsed.packSize * item.quantity;
    const total = wanted.reduce((sum, flavor) => sum + flavor.quantity, 0);

    if (total !== need) {
      throw new BadRequestError(`Phải chia đủ ${need} gói, hiện đang ${total} gói`);
    }

    const products = await orderRepository.findProductsByIds(wanted.map((flavor) => flavor.productId));
    const productById = new Map(products.map((product) => [product.id, product]));
    const outsider = wanted.find((flavor) => {
      const single = parseSku(productById.get(flavor.productId)?.sku ?? "");
      return !single || single.groupCode !== parsed.groupCode || single.packSize !== 1 || single.flavorCode === "MIX";
    });

    if (outsider) {
      throw new BadRequestError("Có vị không thuộc combo này");
    }

    await orderRepository.transaction(async (tx) => {
      // Locks the order row: a concurrent cancel or split waits, then sees our rows.
      const locked = await orderRepository.touchOrder(orderId, SPLITTABLE_STATUSES, tx);

      if (!locked) {
        throw new ConflictError("Đơn hàng vừa được cập nhật, vui lòng tải lại");
      }

      const current = await orderRepository.findItemFlavors(itemId, tx);
      const deltas = sumById([
        ...wanted.map((flavor) => ({ id: flavor.productId, quantity: flavor.quantity })),
        ...current.filter((flavor) => flavor.productId).map((flavor) => ({ id: flavor.productId, quantity: -flavor.quantity })),
      ]);

      for (const [productId, delta] of deltas) {
        if (delta > 0 && !(await orderRepository.decrementStock(productId, delta, tx))) {
          throw new ConflictError(`Không đủ hàng: ${flavorName(productById.get(productId))}`);
        }
        if (delta < 0) await orderRepository.incrementStock(productId, -delta, tx);
      }

      await orderRepository.replaceItemFlavors(
        itemId,
        wanted.map((flavor) => ({
          productId: flavor.productId,
          flavorName: flavorName(productById.get(flavor.productId)),
          quantity: flavor.quantity,
        })),
        tx
      );
    });

    return this.getAdmin(orderId);
  }

  async updateStatusAdmin(id, status, cancelReason) {
    const existing = await orderRepository.findByIdAdmin(id);

    if (!existing) {
      throw new NotFoundError("Không tìm thấy đơn hàng");
    }

    if (!ALLOWED_TRANSITIONS[existing.status].includes(status)) {
      throw new ConflictError("Không thể chuyển đơn hàng sang trạng thái này");
    }

    if (status === ORDER_STATUS.SHIPPING && existing.items.some(needsFlavorSplit)) {
      throw new ConflictError("Còn combo chưa chia vị");
    }

    let data = {};
    if (status === ORDER_STATUS.CANCELLED) data = { cancelReason };
    // S8-5 AC3: completing a COD order means the money was collected.
    if (status === ORDER_STATUS.COMPLETED && existing.paymentStatus === PAYMENT_STATUS.UNPAID) {
      data = { paymentStatus: PAYMENT_STATUS.PAID, paidAt: new Date(), paymentSource: "COD" };
    }

    return this.toAdminOrderResponse(await this.applyStatusChange(existing, status, data));
  }

  // S8-5: PAID or REFUNDED, set by staff.
  async updatePaymentAdmin(id, paymentStatus) {
    const existing = await orderRepository.findByIdAdmin(id);

    if (!existing) {
      throw new NotFoundError("Không tìm thấy đơn hàng");
    }

    const updated =
      paymentStatus === PAYMENT_STATUS.PAID
        ? await this.markPaid(existing, "MANUAL")
        : await this.markRefunded(existing);

    return this.getAdmin(updated.id);
  }

  // The single way an order becomes paid (S8-7 AC5): a later bank-mail or SePay
  // reconciliation calls this with its own source. Paying a PENDING order confirms it.
  async markPaid(order, source) {
    if (order.status === ORDER_STATUS.CANCELLED || order.paymentStatus !== PAYMENT_STATUS.UNPAID) {
      throw new ConflictError("Chỉ đánh dấu đã thanh toán cho đơn chưa thanh toán và chưa huỷ");
    }

    const data = {
      paymentStatus: PAYMENT_STATUS.PAID,
      paidAt: new Date(),
      paymentSource: source,
      ...(order.status === ORDER_STATUS.PENDING && { status: ORDER_STATUS.CONFIRMED }),
    };

    if (!(await orderRepository.updatePayment(order.id, order, data))) {
      throw new ConflictError("Đơn hàng vừa được cập nhật, vui lòng tải lại");
    }

    return { ...order, ...data };
  }

  async markRefunded(order) {
    if (order.status !== ORDER_STATUS.CANCELLED || order.paymentStatus !== PAYMENT_STATUS.PAID) {
      throw new ConflictError("Chỉ hoàn tiền được đơn đã huỷ và đã thanh toán");
    }

    const data = { paymentStatus: PAYMENT_STATUS.REFUNDED };

    if (!(await orderRepository.updatePayment(order.id, order, data))) {
      throw new ConflictError("Đơn hàng vừa được cập nhật, vui lòng tải lại");
    }

    return { ...order, ...data };
  }

  // The single path for changing an order's status, so a cancel restocks
  // whether the customer, an admin or the 12-hour expiry did it.
  async applyStatusChange(order, status, data = {}) {
    if (status === ORDER_STATUS.CANCELLED) data = { cancelledAt: new Date(), ...data };

    await orderRepository.transaction(async (tx) => {
      const changed = await orderRepository.transitionStatus(order.id, order.status, status, tx, data);

      if (!changed) {
        throw new ConflictError("Đơn hàng vừa được cập nhật, vui lòng tải lại");
      }

      if (status !== ORDER_STATUS.CANCELLED) return;

      // Read under the order row lock just taken, so a flavor split saved a moment ago is
      // what gets returned. Combo lines return their single packs; older lines (no flavor
      // rows) return to their own product. A since-deleted product has no stock to return.
      const items = await orderRepository.findItemsWithFlavors(order.id, tx);
      const returns = items.flatMap((item) =>
        item.flavors.length
          ? item.flavors.map((flavor) => ({ id: flavor.productId, quantity: flavor.quantity }))
          : [{ id: item.productId, quantity: item.quantity }]
      );

      for (const [productId, quantity] of sumById(returns.filter((entry) => entry.id))) {
        await orderRepository.incrementStock(productId, quantity, tx);
      }
    });

    return { ...order, ...data, status, updatedAt: new Date() };
  }

  toQuoteResponse(quote) {
    return {
      items: quote.lines.map((line) => ({
        productId: line.productId,
        name: line.product?.name ?? null,
        mixNote: line.mixNote ?? null,
        mixFlavorCount: line.mixFlavorCountNow ?? null,
        imageUrl: line.product?.imageUrl ?? null,
        unitPrice: Number(line.unitPrice),
        quantity: line.quantity,
        available: line.available,
        lineTotal: Number(line.lineTotal),
        status: line.status,
      })),
      subtotal: Number(quote.subtotal),
      shippingFee: Number(quote.shippingFee),
      total: Number(quote.total),
      freeShippingThreshold: Number(quote.freeShippingThreshold),
      canCheckout: quote.canCheckout,
    };
  }

  toOrderResponse(order) {
    return {
      id: order.id,
      code: order.code,
      status: order.status,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      paidAt: order.paidAt ?? null,
      cancelReason: order.cancelReason ?? null,
      cancelledAt: order.cancelledAt ?? null,
      autoCancelAt: autoCancelAt(order),
      shippingName: order.shippingName,
      shippingPhone: order.shippingPhone,
      shippingAddress: order.shippingAddress,
      note: order.note,
      subtotal: Number(order.subtotal),
      shippingFee: Number(order.shippingFee),
      total: Number(order.total),
      items: order.items.map((item) => ({
        id: item.id,
        productId: item.productId,
        productName: item.productName,
        sku: item.sku,
        imageUrl: item.imageUrl,
        unitPrice: Number(item.unitPrice),
        quantity: item.quantity,
        lineTotal: Number(item.lineTotal),
        mixNote: item.mixNote ?? null,
        // The customer sees the split only once staff saved it (S7-4 AC5).
        flavors: item.flavorsConfirmedAt ? this.toFlavorsResponse(item.flavors) : [],
      })),
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  toFlavorsResponse(flavors = []) {
    return flavors.map(({ productId, flavorName: name, quantity }) => ({ productId, flavorName: name, quantity }));
  }

  toAdminOrderResponse(order, flavorOptions = {}) {
    const base = this.toOrderResponse(order);

    return {
      ...base,
      items: base.items.map((item, index) => {
        const source = order.items[index];
        return {
          ...item,
          flavors: this.toFlavorsResponse(source.flavors),
          flavorsConfirmedAt: source.flavorsConfirmedAt ?? null,
          needsFlavorSplit: needsFlavorSplit(source),
          ...(flavorOptions[source.id] && { flavorOptions: flavorOptions[source.id] }),
        };
      }),
      needsFlavorSplit: order.items.some(needsFlavorSplit),
      paymentSource: order.paymentSource ?? null,
      // Null for a guest order (S8-6 AC3).
      customer: order.user ?? null,
      allowedStatuses: ALLOWED_TRANSITIONS[order.status],
    };
  }
}

module.exports = new OrderService();
