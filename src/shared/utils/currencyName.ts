import type { Currency } from '@/shared/types';

type NamedCurrency = Pick<Currency, 'code' | 'name'> & { catalogCode?: string | null };

// The built-in catalog code a currency was seeded as (the ISO code Intl knows it by), or null for
// a custom currency. It differs from `code` once a catalog currency is renamed (TRY shown as "TL").
// A row without the field at all predates the catalog_code column (an older cached snapshot); every
// such row was a catalog currency still under its own code.
export function currencyCatalogCode(currency: NamedCurrency): string | null {
 return currency.catalogCode === undefined ? currency.code : currency.catalogCode;
}

// A currency's name in the given UI language ("US Dollar", "دولار أمريكي", "dollar des États-Unis"),
// from the browser's own currency data, looked up by the catalog code so a renamed currency keeps
// its localized name. Falls back to the stored name for custom currencies, for catalog codes Intl
// doesn't know (e.g. USDT), and for runtimes without Intl.DisplayNames.
export function localizedCurrencyName(currency: NamedCurrency, language: string): string {
 const catalogCode = currencyCatalogCode(currency);
 if (catalogCode) {
  try {
   if (typeof Intl.DisplayNames === 'function') {
    // fallback 'none': an unknown but well-formed code yields undefined (not the code itself), so
    // the stored name wins.
    const localized = new Intl.DisplayNames([language], { type: 'currency', fallback: 'none' }).of(catalogCode);
    if (localized) return localized;
   }
  } catch {
   // a code Intl rejects outright (not 3 letters); use the stored name
  }
 }
 return currency.name || currency.code;
}
