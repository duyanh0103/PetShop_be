const { z } = require("zod");

// Storefront sort options, as comparators over grouped product cards
// (minPrice, latest createdAt, display name). Ties fall back to id in the service.
const SORT_OPTIONS = {
  newest: (a, b) => b.latest - a.latest,
  price_asc: (a, b) => a.minPrice - b.minPrice,
  price_desc: (a, b) => b.minPrice - a.minPrice,
  name_asc: (a, b) => a.name.localeCompare(b.name, "vi"),
};

const listPublicProductSchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(48).optional().default(12),
  search: z.string().trim().optional(),
  categorySlug: z.string().trim().min(1).optional(),
  sort: z
    .enum(Object.keys(SORT_OPTIONS), { error: "Kiểu sắp xếp không hợp lệ" })
    .optional()
    .default("newest"),
});

function validateQuery(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.query);

    if (!result.success) {
      return res.status(400).json({
        message: "Dữ liệu không hợp lệ",
        errors: result.error.flatten().fieldErrors,
      });
    }

    // Express 5's req.query is getter-only; see product.validation.js.
    req.validatedQuery = result.data;
    next();
  };
}

module.exports = {
  SORT_OPTIONS,
  validateListPublicProduct: validateQuery(listPublicProductSchema),
};
