// The primary category (storefront breadcrumb) is the first real category, not a brand.
// Expects categories already ordered by sortOrder.
module.exports = function primaryCategory(categories) {
  return categories.find((category) => category.type !== "BRAND") ?? categories[0] ?? null;
};
