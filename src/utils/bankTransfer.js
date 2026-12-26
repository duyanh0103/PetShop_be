// Shop bank account shown for "Chuyển khoản" (S8-7). Set on Render; without all of
// them the storefront hides the option. BANK_BIN is the VietQR bank id (e.g. 970436).
function bankTransferConfig() {
  const { BANK_BIN, BANK_NAME, BANK_ACCOUNT_NO, BANK_ACCOUNT_NAME } = process.env;
  if (!BANK_BIN || !BANK_ACCOUNT_NO || !BANK_ACCOUNT_NAME) return null;
  return { bankBin: BANK_BIN, bankName: BANK_NAME || null, accountNo: BANK_ACCOUNT_NO, accountName: BANK_ACCOUNT_NAME };
}

module.exports = { bankTransferConfig };
