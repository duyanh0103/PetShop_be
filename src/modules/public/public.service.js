const publicRepository = require("./public.repository");
const { SORT_OPTIONS } = require("./public.validation");
const { NotFoundError } = require("../../utils/errors");
const primaryCategory = require("../../utils/primaryCategory");
const { parseSku, groupKey, compareVariants } = require("../../utils/skuGroup");
const { availableUnits, comboSources, mixFlavorCount, mixNote } = require("../../utils/comboStock");

// Combos report the stock they can draw from their single packs (S7-1 AC2).
const withComboStock = (products) =>
  products.map((product) => ({ ...product, quantity: availableUnits(product, products) }));

function mixInfo(product, products) {
  const combo = comboSources(product, products);
  if (!combo?.mix) return { mixNote: null, mixFlavorCount: null };
  const count = mixFlavorCount(combo);
  return { mixNote: mixNote(combo.packSize, count), mixFlavorCount: count };
}

class PublicService {
  async listCategories() {
    const categories = await publicRepository.findActiveCategories();
    return categories.map(this.toCategoryResponse);
  }

  // One card per SKU group (S6-1); total and pages count groups, not products.
  async listProducts({ page, limit, search, categorySlug, sort }) {
    const products = await publicRepository.findProducts({ search, categorySlug });

    const groups = new Map();
    for (const product of products) {
      const key = groupKey(product.sku);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(product);
    }

    const compare = SORT_OPTIONS[sort];
    const cards = [...groups.values()]
      .map((group) => this.toGroupCard(withComboStock(group)))
      .sort((a, b) => compare(a, b) || (a.card.id < b.card.id ? -1 : 1));

    const total = cards.length;
    const skip = (page - 1) * limit;

    return {
      items: cards.slice(skip, skip + limit).map(({ card }) => card),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  async getProductById(id) {
    const product = await publicRepository.findProductById(id);

    if (!product) {
      throw new NotFoundError("Không tìm thấy sản phẩm");
    }

    const parsed = parseSku(product.sku);
    const siblings = withComboStock(
      parsed
        ? (await publicRepository.findGroupVariants(parsed.groupCode)).filter(
            (sibling) => groupKey(sibling.sku) === parsed.groupCode
          )
        : [product]
    );
    const quantity = siblings.find((sibling) => sibling.id === product.id)?.quantity ?? product.quantity;

    return {
      ...this.toProductResponse({ ...product, quantity }),
      ...mixInfo(product, siblings),
      variants: siblings.sort(compareVariants).map((variant) => this.toVariantResponse(variant, siblings)),
    };
  }

  // Card fields come from the representative product; price, stock and name describe the whole group.
  toGroupCard(group) {
    const sorted = [...group].sort(compareVariants);
    const representative = sorted[0];
    const prices = group.map((product) => Number(product.price));
    const minPrice = Math.min(...prices);
    const flavors = new Set(
      group.map((product) => parseSku(product.sku)?.flavorCode).filter((code) => code && code !== "MIX")
    );
    const name = group.find((product) => product.groupName)?.groupName || representative.name;

    return {
      minPrice,
      name,
      latest: Math.max(...group.map((product) => new Date(product.createdAt).getTime())),
      card: {
        ...this.toProductResponse(representative),
        name,
        price: minPrice,
        priceFrom: prices.some((price) => price !== minPrice),
        inStock: group.some((product) => product.quantity > 0),
        flavorCount: flavors.size,
      },
    };
  }

  toVariantResponse(product, siblings) {
    const parsed = parseSku(product.sku);
    return {
      ...mixInfo(product, siblings),
      id: product.id,
      sku: product.sku,
      flavor: product.flavor,
      flavorCode: parsed?.flavorCode ?? null,
      packSize: parsed?.packSize ?? 1,
      price: Number(product.price),
      quantity: product.quantity,
      inStock: product.quantity > 0,
      imageUrl: product.imageUrl,
    };
  }

  toCategoryResponse(category) {
    return {
      id: category.id,
      name: category.name,
      slug: category.slug,
      description: category.description,
      imageUrl: category.imageUrl,
      type: category.type,
    };
  }

  // Storefront shape: no admin-only fields (isActive, timestamps).
  toProductResponse(product) {
    const categories = (product.categories ?? []).map((link) => link.category);
    const primary = primaryCategory(categories);
    return {
      id: product.id,
      name: product.name,
      sku: product.sku,
      price: Number(product.price),
      quantity: product.quantity,
      inStock: product.quantity > 0,
      imageUrl: product.imageUrl,
      description: product.description,
      flavor: product.flavor,
      groupName: product.groupName,
      category: primary ? { id: primary.id, name: primary.name, slug: primary.slug } : null,
      categories,
    };
  }
}

module.exports = new PublicService();
