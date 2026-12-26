const authMiddleware = require("./auth.middleware");

// Guest checkout (S8-1): no token means a guest. A token is checked as usual (so a
// locked account still gets 401), but only a customer's order is linked to the account.
function optionalCustomer(req, res, next) {
  if (!req.headers.authorization) return next();

  return authMiddleware(req, res, (error) => {
    if (error) return next(error);
    if (req.user?.role !== "CUSTOMER") req.user = undefined;
    return next();
  });
}

module.exports = optionalCustomer;
