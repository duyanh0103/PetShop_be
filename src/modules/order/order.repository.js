const prisma = require("../../configs/prisma");
const {
  toVietnamDate,
  startOfVietnamDay,
  startOfNextVietnamDay,
} = require("../../utils/vietnamTime");
const { normalizePhone } = require("../../utils/phone");

const itemsInclude = { include: { flavors: true } };

const adminInclude = {
  items: itemsInclude,
  user: { select: { id: true, username: true, fullName: true, email: true, phone: true } },
};

class OrderRepository {
  transaction(work) {
    return prisma.$transaction(work, { maxWait: 5000, timeout: 10000 });
  }

  // Same visibility rule as the storefront: the product and at least one of its categories must be active.
  async findSellableProducts(ids) {
    return prisma.product.findMany({
      where: { id: { in: ids }, isActive: true, categories: { some: { category: { isActive: true } } } },
    });
  }

  // Every sellable product of the given SKU groups: the single packs combos draw from.
  async findSellableGroupProducts(groupCodes) {
    return prisma.product.findMany({
      where: {
        isActive: true,
        categories: { some: { category: { isActive: true } } },
        OR: groupCodes.map((code) => ({ sku: { startsWith: `${code}_`, mode: "insensitive" } })),
      },
    });
  }

  // Single packs of the groups, active or not, for the staff flavor picker.
  async findGroupSingles(groupCodes) {
    return prisma.product.findMany({
      where: {
        OR: groupCodes.map((code) => ({ sku: { startsWith: `${code}_`, endsWith: "_1", mode: "insensitive" } })),
        NOT: { sku: { contains: "_MIX_", mode: "insensitive" } },
      },
      orderBy: { sku: "asc" },
    });
  }

  async findProductsByIds(ids) {
    return prisma.product.findMany({ where: { id: { in: ids } } });
  }

  async findItemsWithFlavors(orderId, db = prisma) {
    return db.orderItem.findMany({ where: { orderId }, include: { flavors: true } });
  }

  async findItemFlavors(orderItemId, db = prisma) {
    return db.orderItemFlavor.findMany({ where: { orderItemId } });
  }

  async replaceItemFlavors(orderItemId, flavors, db = prisma) {
    await db.orderItemFlavor.deleteMany({ where: { orderItemId } });
    await db.orderItemFlavor.createMany({ data: flavors.map((flavor) => ({ ...flavor, orderItemId })) });
    return db.orderItem.update({ where: { id: orderItemId }, data: { flavorsConfirmedAt: new Date() } });
  }

  // Row-locks the order while it is still in one of the statuses.
  async touchOrder(id, statuses, db = prisma) {
    const { count } = await db.order.updateMany({
      where: { id, status: { in: statuses } },
      data: { updatedAt: new Date() },
    });

    return count === 1;
  }

  async findUserById(id) {
    return prisma.user.findUnique({ where: { id } });
  }

  // Conditional update: the row lock makes concurrent buyers wait here, and the
  // re-checked condition is what keeps stock from ever going negative.
  async decrementStock(productId, quantity, db = prisma) {
    const { count } = await db.product.updateMany({
      where: { id: productId, quantity: { gte: quantity } },
      data: { quantity: { decrement: quantity } },
    });

    return count === 1;
  }

  async incrementStock(productId, quantity, db = prisma) {
    return db.product.updateMany({
      where: { id: productId },
      data: { quantity: { increment: quantity } },
    });
  }

  // Atomic, so codes are unique. Deliberately runs outside the order transaction:
  // inside it, this one row would make every order wait for the previous commit.
  // The cost is a skipped number when an order then fails.
  async nextOrderCode(db = prisma, now = new Date()) {
    const date = toVietnamDate(now).replaceAll("-", "");

    const counter = await db.orderCounter.upsert({
      where: { date },
      create: { date, value: 1 },
      update: { value: { increment: 1 } },
    });

    return `PS${date}-${String(counter.value).padStart(4, "0")}`;
  }

  async createOrder({ items, ...data }, db = prisma) {
    return db.order.create({
      data: {
        ...data,
        items: {
          create: items.map(({ flavors = [], ...item }) => ({ ...item, flavors: { create: flavors } })),
        },
      },
      include: { items: itemsInclude },
    });
  }

  async findManyByUser({ userId, skip, take }) {
    return prisma.order.findMany({
      where: { userId },
      skip,
      take,
      orderBy: { createdAt: "desc" },
      include: { items: itemsInclude },
    });
  }

  async countByUser(userId) {
    return prisma.order.count({ where: { userId } });
  }

  async findOwnedById(id, userId) {
    return prisma.order.findFirst({
      where: { id, userId },
      include: { items: itemsInclude },
    });
  }

  // Guarded on the status the caller saw: of two concurrent changes only one
  // applies, so a cancel can never restock the same order twice. `data` carries
  // the fields that change with it (cancel reason, payment).
  async transitionStatus(id, from, to, db = prisma, data = {}) {
    const { count } = await db.order.updateMany({
      where: { id, status: from },
      data: { ...data, status: to },
    });

    return count === 1;
  }

  // Guarded like transitionStatus, on the payment status the caller saw.
  async updatePayment(id, { status, paymentStatus }, data, db = prisma) {
    const { count } = await db.order.updateMany({ where: { id, status, paymentStatus }, data });
    return count === 1;
  }

  // Unpaid PENDING orders placed before `before` (S8-3).
  async findOverdue(before) {
    return prisma.order.findMany({
      where: { status: "PENDING", paymentStatus: "UNPAID", createdAt: { lt: before } },
      select: { id: true, status: true, createdAt: true },
    });
  }

  async countPending({ shippingPhone, clientIp }) {
    const [byPhone, byIp] = await Promise.all([
      prisma.order.count({ where: { status: "PENDING", shippingPhone } }),
      clientIp ? prisma.order.count({ where: { status: "PENDING", clientIp } }) : 0,
    ]);
    return Math.max(byPhone, byIp);
  }

  async countByPhone(shippingPhone) {
    return prisma.order.count({ where: { shippingPhone } });
  }

  async findByCodeAndPhone(code, shippingPhone) {
    return prisma.order.findFirst({ where: { code, shippingPhone }, include: { items: itemsInclude } });
  }

  buildAdminWhere({ status, from, to, search, needsFlavorSplit, paymentStatus }) {
    const where = {};

    if (status) {
      where.status = status;
    }

    if (paymentStatus) {
      where.paymentStatus = paymentStatus;
    }

    // "Cần chia vị": a mix line not yet split, on an order that can still be split.
    if (needsFlavorSplit) {
      where.items = { some: { mixNote: { not: null }, flavorsConfirmedAt: null } };
      where.status ??= { in: ["PENDING", "CONFIRMED", "PREPARING"] };
    }

    if (from || to) {
      where.createdAt = {
        ...(from ? { gte: startOfVietnamDay(from) } : {}),
        ...(to ? { lt: startOfNextVietnamDay(to) } : {}),
      };
    }

    if (search) {
      where.OR = [
        { code: { contains: search, mode: "insensitive" } },
        // "+84 912…" finds the stored 0912… (S8-6 AC2).
        { shippingPhone: { contains: normalizePhone(search) ?? search } },
        { shippingName: { contains: search, mode: "insensitive" } },
      ];
    }

    return where;
  }

  async findManyAdmin({ skip, take, ...filters }) {
    return prisma.order.findMany({
      where: this.buildAdminWhere(filters),
      skip,
      take,
      // Pending orders oldest first: the next to auto-cancel is on top (S8-3 AC2).
      orderBy: { createdAt: filters.status === "PENDING" ? "asc" : "desc" },
      include: adminInclude,
    });
  }

  async countAdmin(filters) {
    return prisma.order.count({ where: this.buildAdminWhere(filters) });
  }

  async findByIdAdmin(id) {
    return prisma.order.findUnique({ where: { id }, include: adminInclude });
  }
}

module.exports = new OrderRepository();
