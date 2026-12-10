const productRepository = require("./product.repository");
const categoryRepository = require("../category/category.repository");
const { NotFoundError, BadRequestError, ConflictError } = require("../../utils/errors");
const primaryCategory = require("../../utils/primaryCategory");

// Two admins saving the same SKU at once both pass the lookup; the unique
// index catches the second one, which should still read "SKU đã tồn tại".
async function withSkuConflict(write) {
  try {
    return await write();
  } catch (error) {
    if (error?.code === "P2002" && String(error.meta?.target ?? "").includes("sku")) {
      throw new ConflictError("SKU đã tồn tại");
    }
    throw error;
  }
}

class ProductService {
  async assertCategoriesExist(categoryIds) {
    const found = await categoryRepository.findManyByIds(categoryIds);
    if (found.length !== categoryIds.length) {
      throw new BadRequestError("Danh mục không tồn tại");
    }
  }

  async list({ page, limit, search, categoryId, isActive, sortBy, sortDir }) {
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      productRepository.findMany({
        search,
        categoryId,
        isActive,
        skip,
        take: limit,
        sortBy,
        sortDir,
      }),
      productRepository.count({ search, categoryId, isActive }),
    ]);

    return {
      items: items.map(this.toResponse),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  async getById(id) {
    const product = await productRepository.findById(id);

    if (!product) {
      throw new NotFoundError("Không tìm thấy sản phẩm");
    }

    return this.toResponse(product);
  }

  async create(data) {
    await this.assertCategoriesExist(data.categoryIds);

    const existingSku = await productRepository.findBySku(data.sku);
    if (existingSku) {
      throw new ConflictError("SKU đã tồn tại");
    }

    const product = await withSkuConflict(() => productRepository.create({
      name: data.name,
      sku: data.sku,
      price: data.price,
      quantity: data.quantity ?? 0,
      imageUrl: data.imageUrl ?? null,
      description: data.description ?? null,
      flavor: data.flavor || null,
      groupName: data.groupName || null,
      isActive: data.isActive ?? true,
      categoryIds: data.categoryIds,
    }));

    return this.toResponse(product);
  }

  async update(id, data) {
    const existing = await productRepository.findById(id);

    if (!existing) {
      throw new NotFoundError("Không tìm thấy sản phẩm");
    }

    if (data.categoryIds) {
      await this.assertCategoriesExist(data.categoryIds);
    }

    if (data.sku && data.sku !== existing.sku) {
      const skuOwner = await productRepository.findBySku(data.sku);
      if (skuOwner && skuOwner.id !== id) {
        throw new ConflictError("SKU đã tồn tại");
      }
    }

    const product = await withSkuConflict(() => productRepository.update(id, data));
    return this.toResponse(product);
  }

  async remove(id) {
    const existing = await productRepository.findById(id);

    if (!existing) {
      throw new NotFoundError("Không tìm thấy sản phẩm");
    }

    await productRepository.delete(id);
    return { id };
  }

  async setActiveStatus(id, isActive) {
    const existing = await productRepository.findById(id);

    if (!existing) {
      throw new NotFoundError("Không tìm thấy sản phẩm");
    }

    const product = await productRepository.update(id, { isActive });
    return this.toResponse(product);
  }

  toResponse(product) {
    const categories = product.categories?.map((link) => link.category);
    const primary = primaryCategory(categories ?? []);
    return {
      id: product.id,
      name: product.name,
      sku: product.sku,
      price: Number(product.price),
      quantity: product.quantity,
      imageUrl: product.imageUrl,
      description: product.description,
      flavor: product.flavor,
      groupName: product.groupName,
      isActive: product.isActive,
      category: primary ? { id: primary.id, name: primary.name, slug: primary.slug } : undefined,
      categoryIds: categories?.map((category) => category.id),
      categories,
      createdAt: product.createdAt,
      updatedAt: product.updatedAt,
    };
  }
}

module.exports = new ProductService();
