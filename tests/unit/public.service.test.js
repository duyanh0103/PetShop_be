const { test } = require("node:test");
const assert = require("node:assert/strict");

const publicRepository = require("../../src/modules/public/public.repository");
const publicService = require("../../src/modules/public/public.service");
const { NotFoundError } = require("../../src/utils/errors");

const PRODUCT_ROW = {
  id: "prod-1",
  name: "Hạt khô Royal Canin 3kg",
  sku: "DOG-FOOD-001",
  price: { toString: () => "350000" },
  quantity: 0,
  imageUrl: null,
  description: null,
  isActive: true,
  categories: [
    { category: { id: "brand-1", name: "Royal Canin", slug: "royal-canin", type: "BRAND" } },
    { category: { id: "cat-1", name: "Thức ăn cho chó", slug: "thuc-an-cho-cho", type: "CATEGORY" } },
  ],
  createdAt: new Date(),
  updatedAt: new Date(),
};

test("buildProductWhere requires an active product with at least one active category", () => {
  const where = publicRepository.buildProductWhere({});

  assert.deepEqual(where, {
    isActive: true,
    categories: { some: { category: { isActive: true } } },
  });
});

test("buildProductWhere filters by category slug and name search", () => {
  const where = publicRepository.buildProductWhere({
    search: "royal",
    categorySlug: "thuc-an-cho-cho",
  });

  assert.deepEqual(where.categories, {
    some: { category: { isActive: true, slug: "thuc-an-cho-cho" } },
  });
  assert.deepEqual(where.OR, [
    { name: { contains: "royal", mode: "insensitive" } },
    { groupName: { contains: "royal", mode: "insensitive" } },
  ]);
});

const row = (id, sku, price, quantity, extra = {}) => ({
  ...PRODUCT_ROW,
  id,
  sku,
  name: `Name ${sku}`,
  price: { toString: () => String(price) },
  quantity,
  createdAt: new Date("2026-12-01"),
  ...extra,
});

test("listProducts shows one card per SKU group and paginates by group", async (t) => {
  t.mock.method(publicRepository, "findProducts", async () => [
    row("a", "SNAP70_DUA_1", 16000, 0),
    row("b", "SNAP70_TAO_1", 16000, 5, { groupName: "Snappy Tom 70g" }),
    row("c", "SNAP70_MIX_12", 180000, 2),
    row("d", "PAT-0001", 30000, 0),
    row("e", "BOW70_GTD_1", 20000, 3, { createdAt: new Date("2026-12-05") }),
  ]);

  const page1 = await publicService.listProducts({ page: 1, limit: 2, sort: "price_asc" });
  assert.deepEqual(page1.pagination, { page: 1, limit: 2, total: 3, totalPages: 2 });

  const [snap, bow] = page1.items;
  assert.equal(snap.id, "b"); // in stock, smallest pack, then SKU
  assert.equal(snap.name, "Snappy Tom 70g");
  assert.equal(snap.price, 16000);
  assert.equal(snap.priceFrom, true);
  assert.equal(snap.flavorCount, 2); // MIX is not a flavor
  assert.equal(snap.inStock, true);
  assert.equal(bow.id, "e");
  assert.equal(bow.priceFrom, false);

  const page2 = await publicService.listProducts({ page: 2, limit: 2, sort: "price_asc" });
  assert.equal(page2.items[0].id, "d");
  assert.equal(page2.items[0].inStock, false); // whole group sold out

  const newest = await publicService.listProducts({ page: 1, limit: 12, sort: "newest" });
  assert.equal(newest.items[0].id, "e");
});

test("getProductById returns the same-group variants, dropping look-alike SKUs", async (t) => {
  t.mock.method(publicRepository, "findProductById", async () => row("a", "SNAP70_DUA_1", 16000, 0));
  t.mock.method(publicRepository, "findGroupVariants", async () => [
    row("c", "SNAP70_MIX_12", 180000, 2),
    row("a", "SNAP70_DUA_1", 16000, 0, { flavor: "Cá ngừ & Dứa" }),
    row("b", "SNAP70_TAO_1", 16000, 5),
    row("x", "SNAP70_DUA_1_OLD", 1, 1),
  ]);

  const product = await publicService.getProductById("a");

  // The mix combo has no stock of its own (S7): 5 single packs cannot fill a 12.
  assert.deepEqual(product.variants.map((v) => v.id), ["b", "a", "c"]);
  assert.equal(product.variants[2].quantity, 0);
  assert.equal(product.variants[2].mixNote, "Mix vị: đủ 1 vị (mỗi vị 1 gói) + 11 gói vị ngẫu nhiên, shop chọn");
  assert.deepEqual(product.variants[1], {
    mixNote: null,
    mixFlavorCount: null,
    id: "a",
    sku: "SNAP70_DUA_1",
    flavor: "Cá ngừ & Dứa",
    flavorCode: "DUA",
    packSize: 1,
    price: 16000,
    quantity: 0,
    inStock: false,
    imageUrl: null,
  });
});

test("getProductById gives a non-standard SKU a group of its own", async (t) => {
  t.mock.method(publicRepository, "findProductById", async () => PRODUCT_ROW);
  const variantsMock = t.mock.method(publicRepository, "findGroupVariants", async () => []);

  const product = await publicService.getProductById("prod-1");

  assert.equal(variantsMock.mock.callCount(), 0);
  assert.deepEqual(product.variants.map((v) => v.id), ["prod-1"]);
});

test("public product response hides admin-only fields and exposes inStock", async (t) => {
  t.mock.method(publicRepository, "findProductById", async () => PRODUCT_ROW);

  const product = await publicService.getProductById("prod-1");

  assert.equal(product.price, 350000);
  assert.equal(product.inStock, false);
  assert.equal(product.isActive, undefined);
  assert.deepEqual(product.category, { id: "cat-1", name: "Thức ăn cho chó", slug: "thuc-an-cho-cho" });
  assert.equal(product.createdAt, undefined);
});

test("getProductById throws NotFoundError for hidden or missing products", async (t) => {
  t.mock.method(publicRepository, "findProductById", async () => null);

  await assert.rejects(() => publicService.getProductById("prod-x"), NotFoundError);
});

test("listCategories returns only storefront fields", async (t) => {
  t.mock.method(publicRepository, "findActiveCategories", async () => [
    {
      id: "cat-1",
      name: "Phụ kiện",
      slug: "phu-kien",
      description: null,
      imageUrl: null,
      type: "CATEGORY",
      isActive: true,
      sortOrder: 0,
    },
  ]);

  const [category] = await publicService.listCategories();

  assert.deepEqual(Object.keys(category), ["id", "name", "slug", "description", "imageUrl", "type"]);
});
