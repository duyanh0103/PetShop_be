// Vietnamese mobile numbers in the stored form 0xxxxxxxxx (S8-1 AC2).
// Accepts +84 / 84 prefixes and spaces, dots or dashes between digits.
function normalizePhone(value) {
  let digits = String(value ?? "").replace(/[\s.\-()]/g, "");
  if (digits.startsWith("+84")) digits = `0${digits.slice(3)}`;
  else if (digits.startsWith("84") && digits.length === 11) digits = `0${digits.slice(2)}`;
  return /^0[35789]\d{8}$/.test(digits) ? digits : null;
}

module.exports = { normalizePhone };
