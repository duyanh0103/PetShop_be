const express = require("express");

const publicController = require("./public.controller");
const { validateListPublicProduct } = require("./public.validation");
const { bankTransferConfig } = require("../../utils/bankTransfer");

const router = express.Router();

// Storefront catalog: no authentication, only active records are exposed.
router.get("/categories", (req, res, next) =>
  publicController.listCategories(req, res, next)
);

router.get("/products", validateListPublicProduct, (req, res, next) =>
  publicController.listProducts(req, res, next)
);

router.get("/products/:id", (req, res, next) =>
  publicController.getProductById(req, res, next)
);

// S8-7: the shop account for "Chuyển khoản"; bankTransfer is null when not set up.
router.get("/payment-info", (req, res) =>
  res.status(200).json({ message: "Lấy thông tin thanh toán thành công", data: { bankTransfer: bankTransferConfig() } })
);

module.exports = router;
