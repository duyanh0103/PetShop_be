const prisma = require("../../configs/prisma");

const productInclude = {
  categories: {
    where: { category: { isActive: true } },
    orderBy: { category: { sortOrder: "asc" } },
    select: { category: { select: { id: true, name: true, slug: true, type: true } } },
  },
};

// Visible when at least one linked category is active (and, if filtering, matches the slug).
function visibleCategory(categorySlug) {
  return {
    categories: {
      some: { category: { isActive: true, ...(categorySlug && { slug: categorySlug }) } },
    },
  };
}

class PublicRepository {
  // A product is visible on the storefront only when it is active and at
  // least one of its categories is active.
  buildProductWhere({ search, categorySlug }) {
    const where = { isActive: true, ...visibleCategory(categorySlug) };

    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { groupName: { contains: search, mode: "insensitive" } },
      ];
    }

    return where;
  }

  async findActiveCategories() {
    return prisma.category.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    });
  }

  // Every match, unpaginated: the service groups by SKU before paging.
  // shortcut: grouping happens in memory, fine for a few hundred products; move to a SQL GROUP BY past a few thousand.
  async findProducts({ search, categorySlug }) {
    return prisma.product.findMany({
      where: this.buildProductWhere({ search, categorySlug }),
      include: productInclude,
    });
  }

  // Visible products whose SKU starts with "{groupCode}_"; the service drops non-standard SKUs.
  async findGroupVariants(groupCode) {
    return prisma.product.findMany({
      where: {
        isActive: true,
        ...visibleCategory(),
        sku: { startsWith: `${groupCode}_`, mode: "insensitive" },
      },
    });
  }

  async findProductById(id) {
    return prisma.product.findFirst({
      where: { id, isActive: true, ...visibleCategory() },
      include: productInclude,
    });
  }
}

module.exports = new PublicRepository();
