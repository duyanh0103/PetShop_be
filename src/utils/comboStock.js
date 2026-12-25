const { parseSku } = require("./skuGroup");

const bySku = (a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0);

// S7 (docs/01-BA-sprint-7-combo-mix.md): a pack of N has no stock of its own when
// its group sells the matching single packs. A MIX combo draws from every flavor's
// single pack, a one-flavor combo from that flavor's. Returns null for anything that
// keeps its own stock (single packs, non-standard SKUs, combos without singles).
function comboSources(product, products) {
  const parsed = parseSku(product.sku);
  if (!parsed || parsed.packSize === 1) return null;

  const mix = parsed.flavorCode === "MIX";
  const singles = products
    .filter((other) => {
      const single = parseSku(other.sku);
      return (
        single &&
        single.groupCode === parsed.groupCode &&
        single.packSize === 1 &&
        single.flavorCode !== "MIX" &&
        (mix || single.flavorCode === parsed.flavorCode)
      );
    })
    .sort(bySku);

  if (!singles.length) return null;
  return { mix, packSize: parsed.packSize, singles };
}

// How many units of the product can be sold right now.
function availableUnits(product, products) {
  const combo = comboSources(product, products);
  if (!combo) return product.quantity;

  const stock = combo.singles.reduce((sum, single) => sum + Math.max(single.quantity, 0), 0);
  return Math.floor(stock / combo.packSize);
}

function mixFlavorCount(combo) {
  return combo.singles.filter((single) => single.quantity > 0).length;
}

function mixNote(packSize, flavorCount) {
  if (flavorCount >= packSize) return `Mix ${packSize} vị khác nhau, shop chọn`;
  return `Mix vị: đủ ${flavorCount} vị (mỗi vị 1 gói) + ${packSize - flavorCount} gói vị ngẫu nhiên, shop chọn`;
}

function flavorName(single) {
  return single.flavor || parseSku(single.sku)?.flavorCode || single.name;
}

module.exports = { comboSources, availableUnits, mixFlavorCount, mixNote, flavorName };
