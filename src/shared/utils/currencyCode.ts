// The rule for a currency code (a renamed one, or a custom currency's): 1-10 letters or digits of
// any script, plus $ . _ - — no spaces, and none of the "|" / ">" the Price Calculator's per-user
// keys use as separators. Codes are stored upper-cased. Mirrors CURRENCY_CODE_PATTERN in
// src/server/db.js, which enforces it; this copy lets the form explain the problem in the UI language.
export const CURRENCY_CODE_MAX_LENGTH = 10;

// Built with RegExp rather than a literal: \p{...} needs ES2018, above tsconfig's target.
const CURRENCY_CODE_PATTERN = new RegExp(`^[\\p{L}\\p{N}$._-]{1,${CURRENCY_CODE_MAX_LENGTH}}$`, 'u');

export function normalizeCurrencyCode(raw: string): string {
 return raw.trim().toUpperCase();
}

export function isValidCurrencyCode(code: string): boolean {
 return CURRENCY_CODE_PATTERN.test(code);
}
