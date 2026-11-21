const { test } = require("node:test");
const assert = require("node:assert/strict");

const productRepository = require("../../src/modules/product/product.repository");
const categoryRepository = require("../../src/modules/category/category.repository");
const productService = require("../../src/modules/product/product.service");
const { NotFoundError, BadRequestError, ConflictError } = require("../../src/utils/errors");

test("create throws BadRequestError when some category does not exist", async (t) => {
  t.mock.method(categoryRepository, "findManyByIds", async () => []);

  await assert.rejects(
    () =>
      productService.create({
        name: "Dog Toy",
        sku: "TOY-001",
        price: 10,
        quantity: 5,
        categoryIds: ["missing-category"],
      }),
    BadRequestError
  );
});

test("create throws ConflictError when the SKU is already taken", async (t) => {
  t.mock.method(categoryRepository, "findManyByIds", async () => [{ id: "cat-1" }]);
  t.mock.method(productRepository, "findBySku", async () => ({ id: "existing-product" }));

  await assert.rejects(
    () =>
      productService.create({
        name: "Dog Toy",
        sku: "TOY-001",
        price: 10,
        quantity: 5,
        categoryIds: ["cat-1"],
      }),
    ConflictError
  );
});

test("create returns the product with price coerced to a Number", async (t) => {
  t.mock.method(categoryRepository, "findManyByIds", async () => [{ id: "cat-1" }]);
  t.mock.method(productRepository, "findBySku", async () => null);
  t.mock.method(productRepository, "create", async (data) => ({
    id: "prod-1",
    ...data,
    // Mimics Prisma's Decimal, which stringifies rather than being a plain number.
    price: { toString: () => String(data.price) },
    categories: [
      { category: { id: "brand-1", name: "Kong", slug: "kong", type: "BRAND" } },
      { category: { id: "cat-1", name: "Toys", slug: "toys", type: "CATEGORY" } },
    ],
    createdAt: new Date(),
    updatedAt: new Date(),
  }));

  const result = await productService.create({
    name: "Dog Toy",
    sku: "TOY-001",
    price: 19.99,
    quantity: 5,
    categoryIds: ["cat-1"],
  });

  assert.equal(result.price, 19.99);
  assert.equal(typeof result.price, "number");
  // The primary category is the first real category, never a brand.
  assert.equal(result.category.slug, "toys");
  assert.deepEqual(result.categoryIds, ["brand-1", "cat-1"]);
  assert.equal("categoryId" in result, false);
});

test("update throws BadRequestError when a new category does not exist", async (t) => {
  t.mock.method(productRepository, "findById", async () => ({ id: "prod-1", sku: "TOY-001" }));
  t.mock.method(categoryRepository, "findManyByIds", async () => [{ id: "cat-1" }]);
  const updateMock = t.mock.method(productRepository, "update", async () => ({}));

  await assert.rejects(
    () => productService.update("prod-1", { categoryIds: ["cat-1", "missing"] }),
    BadRequestError
  );
  assert.equal(updateMock.mock.calls.length, 0);
});

test("update throws NotFoundError when the product does not exist", async (t) => {
  t.mock.method(productRepository, "findById", async () => null);

  await assert.rejects(
    () => productService.update("missing-id", { name: "New name" }),
    NotFoundError
  );
});

test("update throws ConflictError when the new SKU belongs to another product", async (t) => {
  t.mock.method(productRepository, "findById", async () => ({
    id: "prod-1",
    sku: "OLD-SKU",
  }));
  t.mock.method(productRepository, "findBySku", async () => ({ id: "other-product" }));

  await assert.rejects(
    () => productService.update("prod-1", { sku: "TAKEN-SKU" }),
    ConflictError
  );
});

test("remove throws NotFoundError when the product does not exist", async (t) => {
  t.mock.method(productRepository, "findById", async () => null);

  await assert.rejects(() => productService.remove("missing-id"), NotFoundError);
});

test("remove deletes the product when it exists", async (t) => {
  t.mock.method(productRepository, "findById", async () => ({ id: "prod-1", sku: "TOY-001" }));
  const deleteMock = t.mock.method(productRepository, "delete", async () => ({}));

  const result = await productService.remove("prod-1");

  assert.equal(result.id, "prod-1");
  assert.equal(deleteMock.mock.calls.length, 1);
});

test("setActiveStatus throws NotFoundError when the product does not exist", async (t) => {
  t.mock.method(productRepository, "findById", async () => null);

  await assert.rejects(() => productService.setActiveStatus("missing-id", false), NotFoundError);
});

test("setActiveStatus updates only isActive and returns the mapped product", async (t) => {
  t.mock.method(productRepository, "findById", async () => ({ id: "prod-1", isActive: true }));
  const updateMock = t.mock.method(productRepository, "update", async (id, data) => ({
    id,
    name: "Dog Toy",
    sku: "TOY-001",
    price: { toString: () => "19.99" },
    quantity: 5,
    isActive: data.isActive,
    categories: [{ category: { id: "cat-1", name: "Toys", slug: "toys", type: "CATEGORY" } }],
    createdAt: new Date(),
    updatedAt: new Date(),
  }));

  const result = await productService.setActiveStatus("prod-1", false);

  assert.equal(result.isActive, false);
  assert.deepEqual(updateMock.mock.calls[0].arguments, ["prod-1", { isActive: false }]);
});

test("create reports a unique-index race on sku as ConflictError", async (t) => {
  t.mock.method(categoryRepository, "findManyByIds", async () => [{ id: "cat-1" }]);
  t.mock.method(productRepository, "findBySku", async () => null);
  t.mock.method(productRepository, "create", async () => {
    throw Object.assign(new Error("Unique constraint failed"), { code: "P2002", meta: { target: ["sku"] } });
  });

  await assert.rejects(
    () => productService.create({ name: "Pate", sku: "PAT-0001", price: 1, categoryIds: ["cat-1"] }),
    (error) => error instanceof ConflictError && error.message === "SKU đã tồn tại"
  );
});
