// SKU standard {CODE}{GRAM}_{FLAVOR}_{PACK} (docs/01-BA-quy-chuan-ten-va-sku.md).
// Older SKUs that don't follow it form a group of their own.
const SKU_STANDARD = /^([A-Z0-9]+)_([A-Z0-9]+)_([1-9]\d*)$/;

function parseSku(sku) {
  const match = SKU_STANDARD.exec(String(sku).toUpperCase());
  if (!match) return null;
  return { groupCode: match[1], flavorCode: match[2], packSize: Number(match[3]) };
}

function groupKey(sku) {
  return parseSku(sku)?.groupCode ?? String(sku).toUpperCase();
}

// Representative order: in stock first, then smallest pack, then SKU.
function compareVariants(a, b) {
  const stock = Number(b.quantity > 0) - Number(a.quantity > 0);
  if (stock) return stock;
  const pack = (parseSku(a.sku)?.packSize ?? 1) - (parseSku(b.sku)?.packSize ?? 1);
  if (pack) return pack;
  return a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0;
}

module.exports = { parseSku, groupKey, compareVariants };
