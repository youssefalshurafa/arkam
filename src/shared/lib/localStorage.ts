import type {
 AiSettings,
 DataCache,
 ExchangeSettings,
 LedgerColumnKey,
 LedgerFilterState,
 PdfColVisibility,
 PdfSettings,
 SearchTag,
 SearchTagKind,
 StoredLedgerSettings,
 TransactionColumnVisibility,
 TransactionTableSettings,
 TxFilterState,
} from '@/shared/types';

// Fired whenever any per-user-synced setting is written to localStorage (see the calls
// below and the explicit call sites listed in sharedTableSettings.ts's callers). page.tsx
// listens for this to debounce-push the user's settings snapshot to the server, so a
// change made on one device shows up on the user's other devices/browsers.
export function notifySettingsChanged(): void {
 if (typeof window === 'undefined') return;
 window.dispatchEvent(new Event('arkam:settings-changed'));
}

// Theme preference (Light / Dark / System). Per DEVICE: stored only in this browser's
// localStorage and never synced to the server (see sharedTableSettings.ts), so a phone
// set to light stays light whatever the user's PC uses. 'system' follows the OS via
// matchMedia.
export type ThemeChoice = 'light' | 'dark' | 'system';
export const themeStorageKey = 'arkam:theme';

export function getStoredTheme(): ThemeChoice {
 if (typeof window === 'undefined') return 'system';
 try {
  const raw = window.localStorage.getItem(themeStorageKey);
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'system';
 } catch {
  return 'system';
 }
}

export function saveStoredTheme(theme: ThemeChoice): void {
 if (typeof window === 'undefined') return;
 try {
  // No notifySettingsChanged(): that triggers the per-user server sync, which the theme
  // deliberately stays out of.
  window.localStorage.setItem(themeStorageKey, theme);
 } catch {
  // Ignore write failures (private mode / quota) — theme just won't persist.
 }
}

// Base reading order is date, amount, commission, exchange rate, counterparty (left to
// right in English/French); Arabic's RTL layout mirrors this order automatically via the
// browser's native right-to-left table rendering, so no separate order is needed per language.
export const defaultLedgerColumnOrder: LedgerColumnKey[] = [
 'created',
 'description',
 'amount',
 'commission',
 'exchangeRate',
 'direction',
 'type',
 'currency',
 'netChange',
 'runningBalance',
 'counterparty',
];
export const ledgerColumnOrderStorageKeyPrefix = 'arkam:ledger-col-order:';
// Legacy global key — read once during migration so existing orders aren't lost.
export const legacyLedgerColumnOrderStorageKey = 'arkam:ledger-column-order';
export const ledgerColumnVisibilityStorageKeyPrefix = 'arkam:ledger-cols:';
// User-defined order of organization cards on the clients page (keys: org id as
// string, or '__unassigned__'). Persisted so the arrangement survives refreshes.
export const clientsOrgOrderStorageKey = 'arkam:clients-org-order';
export function getStoredClientsOrgOrder(): string[] {
 if (typeof window === 'undefined') return [];
 try {
  const raw = window.localStorage.getItem(clientsOrgOrderStorageKey);
  const parsed = raw ? JSON.parse(raw) : [];
  return Array.isArray(parsed) ? parsed.map(String) : [];
 } catch {
  return [];
 }
}
export const pdfSettingsStorageKey = 'arkam:pdf-settings';
export const pdfColsStorageKeyPrefix = 'arkam:pdf-cols:';
export const pdfDateRangeStorageKeyPrefix = 'arkam:pdf-date-range:';
export const transactionTableSettingsStorageKey = 'arkam:transaction-table-settings';
// Archive is a distinct table from the main Transactions table (different rows, different
// columns like "more info"), so its column visibility/date-format is stored separately —
// hiding a column in one must not affect the other.
export const archiveTableSettingsStorageKey = 'arkam:archive-table-settings';
// On-screen table zoom level, keyed per table ('ledger' | 'transactions'). A pure
// viewing preference (like a spreadsheet's zoom), so it is stored globally rather
// than per-client. Lets mobile users shrink these wide tables to see every column.
export const tableZoomStorageKeyPrefix = 'arkam:table-zoom:';
export const minTableZoom = 0.5;
export const maxTableZoom = 1.2;

export function getStoredTableZoom(key: 'ledger' | 'transactions'): number {
 if (typeof window === 'undefined') return 1;
 try {
  const raw = window.localStorage.getItem(tableZoomStorageKeyPrefix + key);
  if (!raw) return 1;
  const parsed = parseFloat(raw);
  if (isNaN(parsed)) return 1;
  return Math.min(maxTableZoom, Math.max(minTableZoom, parsed));
 } catch {
  return 1;
 }
}

export function saveTableZoom(key: 'ledger' | 'transactions', value: number) {
 try {
  window.localStorage.setItem(tableZoomStorageKeyPrefix + key, String(value));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}

// Draggable position (viewport px, from top-left) of the floating AI chat launcher — a pure
// per-device screen-layout preference like table zoom above, so it is never synced through
// snapshotUserSettings/applyUserSettings. null means "use the default bottom-corner CSS
// position" (the user hasn't dragged it on this device yet).
export const aiChatButtonPositionStorageKey = 'arkam:ai-chat-button-position';

export function getStoredAiChatButtonPosition(): { x: number; y: number } | null {
 if (typeof window === 'undefined') return null;
 try {
  const raw = window.localStorage.getItem(aiChatButtonPositionStorageKey);
  if (!raw) return null;
  const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown };
  if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number' || !Number.isFinite(parsed.x) || !Number.isFinite(parsed.y)) return null;
  return { x: parsed.x, y: parsed.y };
 } catch {
  return null;
 }
}

export function saveAiChatButtonPosition(position: { x: number; y: number }) {
 try {
  window.localStorage.setItem(aiChatButtonPositionStorageKey, JSON.stringify(position));
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}

// How often (in seconds) the Live Rates screen re-polls the feed while it is open.
export const liveRatesIntervalStorageKey = 'arkam:live-rates-interval';
export const defaultLiveRatesInterval = 5;
export const minLiveRatesInterval = 2;
export const maxLiveRatesInterval = 3600;

export function getStoredLiveRatesInterval(): number {
 if (typeof window === 'undefined') return defaultLiveRatesInterval;
 try {
  const raw = window.localStorage.getItem(liveRatesIntervalStorageKey);
  if (!raw) return defaultLiveRatesInterval;
  const parsed = parseInt(raw, 10);
  if (isNaN(parsed)) return defaultLiveRatesInterval;
  return Math.min(maxLiveRatesInterval, Math.max(minLiveRatesInterval, parsed));
 } catch {
  return defaultLiveRatesInterval;
 }
}

export function saveLiveRatesInterval(value: number) {
 try {
  window.localStorage.setItem(liveRatesIntervalStorageKey, String(value));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}

// The Price Calculator page's last-typed inputs, per user (synced across devices — see
// USER_ONLY_EXACT_KEYS in sharedTableSettings.ts). Values are kept as the raw typed strings
// so the fields come back exactly as left.
// - `bridges`: the currency each foreign currency is priced THROUGH (default USD; the main
//   currency's own code means "direct").
// - `rates`: one entry per currency PAIR, keyed without direction (see priceCalculatorPairKey),
//   as "1 <base> = <value> <the other>". Being directionless, "1 USD = 10.45 MAD" is the same
//   entry whether it is the main-currency leg of a USD route or USD's own direct rate.
// - `commissions`: the signed commission per route, keyed "<foreign>><bridge>" (priceCalculatorRouteKey)
//   — AED through USD is typically +0.5, CHF through USD −3.7.
// - `mainPerUsd` / `commissionPct`: the older single values, kept only as the fallback for the
//   MAD/USD-style pair and the USD routes until they get an entry of their own.
export const priceCalculatorStorageKey = 'arkam:price-calculator';

export type PriceCalculatorRate = { base: string; value: string };

export type StoredPriceCalculator = {
 foreignCode: string;
 amount: string;
 /** Decimals shown on the final price. */
 decimals: number;
 bridges: Record<string, string>;
 rates: Record<string, PriceCalculatorRate>;
 commissions: Record<string, string>;
 mainPerUsd: string;
 commissionPct: string;
};

export const PRICE_CALCULATOR_DEFAULT_DECIMALS = 3;
export const PRICE_CALCULATOR_MAX_DECIMALS = 8;

export const priceCalculatorPairKey = (a: string, b: string) => [a, b].sort().join('|');
export const priceCalculatorRouteKey = (foreign: string, bridge: string) => `${foreign}>${bridge}`;

const emptyPriceCalculator: StoredPriceCalculator = {
 foreignCode: '',
 amount: '',
 decimals: PRICE_CALCULATOR_DEFAULT_DECIMALS,
 bridges: {},
 rates: {},
 commissions: {},
 mainPerUsd: '',
 commissionPct: '',
};

function readMap<T>(value: unknown, accept: (v: unknown) => v is T): Record<string, T> {
 const out: Record<string, T> = {};
 if (value && typeof value === 'object') {
  for (const [key, entry] of Object.entries(value)) {
   if (accept(entry)) out[key] = entry;
  }
 }
 return out;
}

const isString = (v: unknown): v is string => typeof v === 'string';
const isPriceCalculatorRate = (v: unknown): v is PriceCalculatorRate =>
 !!v && typeof v === 'object' && typeof (v as PriceCalculatorRate).base === 'string' && typeof (v as PriceCalculatorRate).value === 'string';
const readDecimals = (v: unknown) =>
 typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= PRICE_CALCULATOR_MAX_DECIMALS ? v : PRICE_CALCULATOR_DEFAULT_DECIMALS;

export function getStoredPriceCalculator(): StoredPriceCalculator {
 if (typeof window === 'undefined') return emptyPriceCalculator;
 try {
  const raw = window.localStorage.getItem(priceCalculatorStorageKey);
  if (!raw) return emptyPriceCalculator;
  const parsed = JSON.parse(raw) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== 'object') return emptyPriceCalculator;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');

  const rates = readMap(parsed.rates, isPriceCalculatorRate);
  const commissions: Record<string, string> = {};
  // Saves from before the bridge currency was selectable: everything went through USD, with
  // rates and quote directions per foreign code and commissions keyed by the bare code.
  const legacyRates = readMap(parsed.foreignRates, isString);
  const legacyQuotes = readMap(parsed.foreignQuotes, isString);
  for (const code of new Set([...Object.keys(legacyRates), ...Object.keys(legacyQuotes)])) {
   const key = priceCalculatorPairKey(code, 'USD');
   if (!rates[key]) rates[key] = { base: legacyQuotes[code] === 'usd-per-foreign' ? code : 'USD', value: legacyRates[code] ?? '' };
  }
  for (const [key, value] of Object.entries(readMap(parsed.commissions, isString))) {
   const route = key.includes('>') ? key : priceCalculatorRouteKey(key, 'USD');
   if (key.includes('>') || !(route in commissions)) commissions[route] = value;
  }

  return {
   foreignCode: str(parsed.foreignCode),
   amount: str(parsed.amount),
   decimals: readDecimals(parsed.decimals),
   bridges: readMap(parsed.bridges, isString),
   rates,
   commissions,
   mainPerUsd: str(parsed.mainPerUsd),
   commissionPct: str(parsed.commissionPct),
  };
 } catch {
  return emptyPriceCalculator;
 }
}

export function savePriceCalculator(value: StoredPriceCalculator) {
 try {
  window.localStorage.setItem(priceCalculatorStorageKey, JSON.stringify(value));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}
// Remembers the last ledger account the user viewed per client, so refreshing the
// page (or revisiting the client) restores that account instead of jumping to the first.
export const ledgerLastAccountStorageKeyPrefix = 'arkam:ledger-last-account:';

export function getStoredLedgerAccountId(clientId: number): number | null {
 if (typeof window === 'undefined') return null;
 try {
  const raw = window.localStorage.getItem(ledgerLastAccountStorageKeyPrefix + clientId);
  if (!raw) return null;
  const parsed = parseInt(raw, 10);
  return isNaN(parsed) ? null : parsed;
 } catch {
  return null;
 }
}

export function setStoredLedgerAccountId(clientId: number, accountId: number) {
 if (typeof window === 'undefined') return;
 try {
  window.localStorage.setItem(ledgerLastAccountStorageKeyPrefix + clientId, String(accountId));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}
// Sort direction of the harvest transactions table (by time). Persisted per-device so the
// user's choice survives a refresh instead of snapping back to the default each time.
export const harvestSortDirStorageKey = 'arkam:harvest-sort-dir';

export function getStoredHarvestSortDir(): 'asc' | 'desc' {
 if (typeof window === 'undefined') return 'asc';
 try {
  return window.localStorage.getItem(harvestSortDirStorageKey) === 'desc' ? 'desc' : 'asc';
 } catch {
  return 'asc';
 }
}

export function saveHarvestSortDir(dir: 'asc' | 'desc') {
 try {
  window.localStorage.setItem(harvestSortDirStorageKey, dir);
  notifySettingsChanged();
 } catch {
  /* ignore */
 }
}
export const dataCacheStorageKey = 'arkam:data-cache';

// The snapshot is tagged with the id of the user who wrote it AND the workspace it
// was fetched for. readDataCache only returns it when both match, so another
// account signing in on the same browser can never read the previous user's
// financial data from the cache (regardless of any purge timing), and switching
// between two workspaces owned by the same user can never read the other
// workspace's data either.
type StoredDataCache = DataCache & { ownerId: string | null; workspaceId: string | null };

export function readDataCache(ownerId: string | null | undefined, workspaceId: string | null | undefined): DataCache | null {
 try {
  const raw = typeof window !== 'undefined' ? window.sessionStorage.getItem(dataCacheStorageKey) : null;
  if (!raw) return null;
  const parsed = JSON.parse(raw) as StoredDataCache;
  // Only hand back a cache that belongs to the current user AND workspace.
  if (!ownerId || parsed.ownerId !== ownerId) return null;
  if (!workspaceId || parsed.workspaceId !== workspaceId) return null;
  delete (parsed as { ownerId?: unknown }).ownerId;
  delete (parsed as { workspaceId?: unknown }).workspaceId;
  return parsed;
 } catch {
  return null;
 }
}

export function saveDataCache(data: DataCache, ownerId: string | null | undefined, workspaceId: string | null | undefined) {
 try {
  const payload: StoredDataCache = { ...data, ownerId: ownerId ?? null, workspaceId: workspaceId ?? null };
  window.sessionStorage.setItem(dataCacheStorageKey, JSON.stringify(payload));
 } catch {
  /* ignore — cache is best-effort */
 }
}
export const defaultLedgerColumnVisibility: Record<LedgerColumnKey, boolean> = {
 created: true,
 counterparty: true,
 direction: false,
 type: false,
 amount: true,
 currency: false,
 exchangeRate: true,
 commission: true,
 netChange: true,
 runningBalance: true,
 description: true,
};

// Column show/hide is stored per client so each client's ledger keeps its own choice.
export function getStoredLedgerColumnVisibility(clientId: number | null | undefined): Record<LedgerColumnKey, boolean> {
 if (typeof window === 'undefined' || !clientId) return { ...defaultLedgerColumnVisibility };
 try {
  const raw = window.localStorage.getItem(ledgerColumnVisibilityStorageKeyPrefix + clientId);
  if (!raw) return { ...defaultLedgerColumnVisibility };
  return { ...defaultLedgerColumnVisibility, ...JSON.parse(raw) };
 } catch {
  return { ...defaultLedgerColumnVisibility };
 }
}
// Per-client ledger display settings (decimals, currency symbol, date format), stored
// alongside column visibility so each client's ledger keeps its own preferences.
export const ledgerSettingsStorageKeyPrefix = 'arkam:ledger-settings:';
export const defaultLedgerSettings: StoredLedgerSettings = {
 decimals: 0,
 showCurrencySymbol: true,
 dateFormat: 'day-month',
 highlightNetChange: true,
 netChangeHighlightColor: '#eff6ff',
 rowHighlightColor: '#fde68a',
 rowClickHighlight: true,
};
export function getStoredLedgerSettings(clientId: number | null | undefined): StoredLedgerSettings {
 if (typeof window === 'undefined' || !clientId) return { ...defaultLedgerSettings };
 try {
  const raw = window.localStorage.getItem(ledgerSettingsStorageKeyPrefix + clientId);
  if (!raw) return { ...defaultLedgerSettings };
  return { ...defaultLedgerSettings, ...JSON.parse(raw) };
 } catch {
  return { ...defaultLedgerSettings };
 }
}
// The row-highlight "pen" colors a user can save and instantly switch between (see the ledger
// settings modal) — unlike rowHighlightColor above (which client's ledger is currently using,
// per client), this is a single global palette of 3 colors shared across every client's ledger,
// since it's a personal toolkit rather than a per-client display preference.
export const ledgerHighlightPresetsStorageKey = 'arkam:ledger-highlight-presets';
export const defaultLedgerHighlightPresets: [string, string, string] = ['#fde68a', '#bbf7d0', '#fecaca'];
export function getStoredLedgerHighlightPresets(): [string, string, string] {
 if (typeof window === 'undefined') return [...defaultLedgerHighlightPresets];
 try {
  const raw = window.localStorage.getItem(ledgerHighlightPresetsStorageKey);
  if (!raw) return [...defaultLedgerHighlightPresets];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length !== 3 || !parsed.every((v) => typeof v === 'string')) return [...defaultLedgerHighlightPresets];
  return parsed as [string, string, string];
 } catch {
  return [...defaultLedgerHighlightPresets];
 }
}
export function saveLedgerHighlightPresets(presets: [string, string, string]) {
 if (typeof window === 'undefined') return;
 try {
  window.localStorage.setItem(ledgerHighlightPresetsStorageKey, JSON.stringify(presets));
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}
// Row keys the user has click-highlighted, stored per client so highlights persist.
// Each key maps to the color it was highlighted with, so changing the setting later
// does not retroactively recolor already-highlighted rows.
export const ledgerHighlightsStorageKeyPrefix = 'arkam:ledger-highlights:';
export const txHighlightsStorageKey = 'arkam:tx-highlights';
export const txRowSettingsStorageKey = 'arkam:tx-row-settings';
export function getStoredTxHighlights(): Map<number, string> {
 if (typeof window === 'undefined') return new Map();
 try {
  const raw = window.localStorage.getItem(txHighlightsStorageKey);
  const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  if (!parsed || typeof parsed !== 'object') return new Map();
  return new Map(Object.entries(parsed).map(([k, v]) => [Number(k), String(v)]));
 } catch {
  return new Map();
 }
}
export function getStoredTxRowSettings(): { rowClickHighlight: boolean; rowHighlightColor: string } {
 if (typeof window === 'undefined') return { rowClickHighlight: true, rowHighlightColor: '#fde68a' };
 try {
  const raw = window.localStorage.getItem(txRowSettingsStorageKey);
  const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  return {
   rowClickHighlight: typeof parsed?.rowClickHighlight === 'boolean' ? parsed.rowClickHighlight : true,
   rowHighlightColor: typeof parsed?.rowHighlightColor === 'string' ? parsed.rowHighlightColor : '#fde68a',
  };
 } catch {
  return { rowClickHighlight: true, rowHighlightColor: '#fde68a' };
 }
}
// Archive keeps its own row-highlight marks and click-mode preference, entirely separate
// from the Transactions table's (see txHighlightsStorageKey/txRowSettingsStorageKey above).
// A transaction missing a party shows in BOTH the Archive and Transactions tables at once
// (same id), so sharing one highlight map would mark it highlighted on both pages from a
// single click — these mirror keys keep the two pages' marks independent.
export const archiveHighlightsStorageKey = 'arkam:archive-highlights';
export const archiveRowSettingsStorageKey = 'arkam:archive-row-settings';
export function getStoredArchiveHighlights(): Map<number, string> {
 if (typeof window === 'undefined') return new Map();
 try {
  const raw = window.localStorage.getItem(archiveHighlightsStorageKey);
  const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  if (!parsed || typeof parsed !== 'object') return new Map();
  return new Map(Object.entries(parsed).map(([k, v]) => [Number(k), String(v)]));
 } catch {
  return new Map();
 }
}
export function getStoredArchiveRowSettings(): { rowClickHighlight: boolean; rowHighlightColor: string } {
 if (typeof window === 'undefined') return { rowClickHighlight: true, rowHighlightColor: '#fde68a' };
 try {
  const raw = window.localStorage.getItem(archiveRowSettingsStorageKey);
  const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  return {
   rowClickHighlight: typeof parsed?.rowClickHighlight === 'boolean' ? parsed.rowClickHighlight : true,
   rowHighlightColor: typeof parsed?.rowHighlightColor === 'string' ? parsed.rowHighlightColor : '#fde68a',
  };
 } catch {
  return { rowClickHighlight: true, rowHighlightColor: '#fde68a' };
 }
}
export function getStoredLedgerHighlights(clientId: number | null | undefined): Map<string, string> {
 if (typeof window === 'undefined' || !clientId) return new Map();
 try {
  const raw = window.localStorage.getItem(ledgerHighlightsStorageKeyPrefix + clientId);
  const parsed = raw ? JSON.parse(raw) : null;
  if (!parsed) return new Map();
  // New format: { key: color }
  if (!Array.isArray(parsed) && typeof parsed === 'object') {
   return new Map(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
  }
  // Legacy format: string[] — treat each key as highlighted with a default color
  if (Array.isArray(parsed)) {
   return new Map((parsed as unknown[]).map((k) => [String(k), '#fde68a']));
  }
  return new Map();
 } catch {
  return new Map();
 }
}
export const defaultPdfColVisibility: PdfColVisibility = {
 created: true,
 counterparty: false,
 direction: false,
 type: false,
 amount: true,
 currency: false,
 exchangeRate: true,
 commission: true,
 netChange: true,
 runningBalance: true,
 description: true,
};

export const defaultTransactionColumnVisibility: TransactionColumnVisibility = {
 created: true,
 description: true,
 type: true,
 accountFrom: true,
 accountTo: true,
 amount: true,
 exchangeRate: true,
 charges: true,
 commission: true,
};

export const defaultTransactionTableSettings: TransactionTableSettings = {
 columns: defaultTransactionColumnVisibility,
 dateFormat: 'full',
};
export function getStoredPdfCols(accountId: number): PdfColVisibility {
 if (typeof window === 'undefined') return defaultPdfColVisibility;
 try {
  const raw = window.localStorage.getItem(pdfColsStorageKeyPrefix + accountId);
  if (!raw) return defaultPdfColVisibility;
  return { ...defaultPdfColVisibility, ...JSON.parse(raw) };
 } catch {
  return defaultPdfColVisibility;
 }
}

export function savePdfCols(accountId: number, cols: PdfColVisibility) {
 try {
  window.localStorage.setItem(pdfColsStorageKeyPrefix + accountId, JSON.stringify(cols));
  notifySettingsChanged();
 } catch {
  /* ignore */
 }
}

export function getStoredPdfDateRange(accountId: number): { fromDate: string; toDate: string } | null {
 if (typeof window === 'undefined') return null;
 try {
  const raw = window.localStorage.getItem(pdfDateRangeStorageKeyPrefix + accountId);
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  if (typeof parsed?.fromDate === 'string' && typeof parsed?.toDate === 'string') {
   return { fromDate: parsed.fromDate, toDate: parsed.toDate };
  }
  return null;
 } catch {
  return null;
 }
}

export function savePdfDateRange(accountId: number, fromDate: string, toDate: string) {
 try {
  window.localStorage.setItem(pdfDateRangeStorageKeyPrefix + accountId, JSON.stringify({ fromDate, toDate }));
  notifySettingsChanged();
 } catch {
  /* ignore */
 }
}

function getStoredTableSettings(storageKey: string): TransactionTableSettings {
 if (typeof window === 'undefined') return defaultTransactionTableSettings;
 try {
  const raw = window.localStorage.getItem(storageKey);
  if (!raw) return defaultTransactionTableSettings;
  const parsed = JSON.parse(raw);
  return {
   ...defaultTransactionTableSettings,
   ...parsed,
   columns: { ...defaultTransactionColumnVisibility, ...(parsed?.columns ?? {}) },
  };
 } catch {
  return defaultTransactionTableSettings;
 }
}

function saveTableSettings(storageKey: string, settings: TransactionTableSettings) {
 try {
  window.localStorage.setItem(storageKey, JSON.stringify(settings));
 } catch {
  /* ignore */
 }
}

export function getStoredTransactionTableSettings(): TransactionTableSettings {
 return getStoredTableSettings(transactionTableSettingsStorageKey);
}

export function saveTransactionTableSettings(settings: TransactionTableSettings) {
 saveTableSettings(transactionTableSettingsStorageKey, settings);
}

export function getStoredArchiveTableSettings(): TransactionTableSettings {
 return getStoredTableSettings(archiveTableSettingsStorageKey);
}

export function saveArchiveTableSettings(settings: TransactionTableSettings) {
 saveTableSettings(archiveTableSettingsStorageKey, settings);
}
export const defaultPdfSettings: PdfSettings = {
 decimals: 2,
 fontFamily: 'Arial, Helvetica, sans-serif',
 fontSize: 12,
 headFontSize: 13,
 companyName: '',
 showCompanyName: false,
 dateFormat: 'full',
 showPreBalance: true,
 showMetaClient: true,
 showMetaCurrency: true,
 showMetaPeriod: true,
 showFooter: true,
 showGeneratedOn: true,
 showCurrencySymbol: true,
 highlightNetChange: true,
 fileNameParts: [
  { key: 'type', enabled: true },
  { key: 'company', enabled: false },
  { key: 'client', enabled: true },
  { key: 'currency', enabled: true },
  { key: 'range', enabled: true },
 ],
 fileNameSeparator: ' - ',
 fileNameDateStyle: 'iso',
};
export function getStoredPdfSettings(): PdfSettings {
 if (typeof window === 'undefined') return defaultPdfSettings;
 try {
  const raw = window.localStorage.getItem(pdfSettingsStorageKey);
  if (!raw) return defaultPdfSettings;
  const parsed = JSON.parse(raw);
  return { ...defaultPdfSettings, ...parsed };
 } catch {
  return defaultPdfSettings;
 }
}
// Workspace-wide exchange (صرف) rules. Shared across members via sharedTableSettings so the
// tolerance limit is consistent for everyone in the workspace.
export const exchangeSettingsStorageKey = 'arkam:exchange-settings';
export const defaultExchangeSettings: ExchangeSettings = {
 tolerance: 5,
};
export function getStoredExchangeSettings(): ExchangeSettings {
 if (typeof window === 'undefined') return defaultExchangeSettings;
 try {
  const raw = window.localStorage.getItem(exchangeSettingsStorageKey);
  if (!raw) return defaultExchangeSettings;
  const parsed = JSON.parse(raw);
  const tolerance = Number(parsed?.tolerance);
  return { tolerance: Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : defaultExchangeSettings.tolerance };
 } catch {
  return defaultExchangeSettings;
 }
}
export function saveExchangeSettings(settings: ExchangeSettings) {
 if (typeof window === 'undefined') return;
 try {
  window.localStorage.setItem(exchangeSettingsStorageKey, JSON.stringify(settings));
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}
// Per-browser AI-features toggle. Plain localStorage (like pdfSettings) rather than the
// workspace-shared mechanism — this is a personal preference, not a workspace-wide rule.
export const aiSettingsStorageKey = 'arkam:ai-settings';
export const defaultAiSettings: AiSettings = {
 enabled: false,
};
export function getStoredAiSettings(): AiSettings {
 if (typeof window === 'undefined') return defaultAiSettings;
 try {
  const raw = window.localStorage.getItem(aiSettingsStorageKey);
  if (!raw) return defaultAiSettings;
  const parsed = JSON.parse(raw);
  return { enabled: Boolean(parsed?.enabled) };
 } catch {
  return defaultAiSettings;
 }
}
export function saveAiSettings(settings: AiSettings) {
 if (typeof window === 'undefined') return;
 try {
  window.localStorage.setItem(aiSettingsStorageKey, JSON.stringify(settings));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}
// Per-currency digit grouping for exported PDFs only (picked in the export dialogs): how many
// digits sit in the rightmost thousands group, keyed by currency code (e.g. { IQD: 4 } prints
// 1600540 as 160,0540). A currency absent from the map uses the normal 3. On-screen amounts never
// read this. A personal export preference like pdfSettings, so it's per-user (sharedTableSettings).
export const numberGroupingStorageKey = 'arkam:number-grouping';
export const minFirstGroupSize = 3;
export const maxFirstGroupSize = 4;
export function getStoredNumberGrouping(): Record<string, number> {
 if (typeof window === 'undefined') return {};
 try {
  const raw = window.localStorage.getItem(numberGroupingStorageKey);
  const parsed = raw ? JSON.parse(raw) : {};
  const out: Record<string, number> = {};
  if (parsed && typeof parsed === 'object') {
   for (const [code, size] of Object.entries(parsed)) {
    const n = Number(size);
    if (Number.isInteger(n) && n > minFirstGroupSize && n <= maxFirstGroupSize) out[code] = n;
   }
  }
  return out;
 } catch {
  return {};
 }
}
export function saveNumberGrouping(grouping: Record<string, number>) {
 if (typeof window === 'undefined') return;
 try {
  window.localStorage.setItem(numberGroupingStorageKey, JSON.stringify(grouping));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}
export function saveFirstGroupSize(currencyCode: string, size: number) {
 const next = getStoredNumberGrouping();
 if (size === minFirstGroupSize) delete next[currencyCode];
 else next[currencyCode] = size;
 saveNumberGrouping(next);
}

// Moves every entry whose key or value names `from` over to `to`. Entries that move are written
// after the untouched ones, so they win over a stale entry already sitting under the new key.
function rekeyMap<T>(map: Record<string, T>, rekey: (key: string) => string, revalue: (value: T) => T): { map: Record<string, T>; changed: boolean } {
 const kept: Record<string, T> = {};
 const moved: Record<string, T> = {};
 for (const [key, value] of Object.entries(map)) {
  const nextKey = rekey(key);
  const nextValue = revalue(value);
  if (nextKey !== key || nextValue !== value) moved[nextKey] = nextValue;
  else kept[key] = value;
 }
 return { map: { ...kept, ...moved }, changed: Object.keys(moved).length > 0 };
}

/**
 * The Price Calculator's saved state with currency code `from` renamed to `to` everywhere it
 * appears (picked currency, bridges, pair-keyed rates and their base, route-keyed commissions), or
 * null when nothing mentions `from`.
 */
export function renameCurrencyInPriceCalculator(state: StoredPriceCalculator, from: string, to: string): StoredPriceCalculator | null {
 const swap = (code: string) => (code === from ? to : code);
 const bridges = rekeyMap(state.bridges, swap, swap);
 const rates = rekeyMap(
  state.rates,
  (key) => {
   const [a, b, ...rest] = key.split('|');
   return b === undefined || rest.length ? key : priceCalculatorPairKey(swap(a), swap(b));
  },
  (rate) => (rate.base === from ? { ...rate, base: to } : rate),
 );
 const commissions = rekeyMap(state.commissions, (key) => key.split('>').map(swap).join('>'), (value) => value);
 const foreignCode = swap(state.foreignCode);
 if (!bridges.changed && !rates.changed && !commissions.changed && foreignCode === state.foreignCode) return null;
 return { ...state, foreignCode, bridges: bridges.map, rates: rates.map, commissions: commissions.map };
}

/**
 * Renaming a currency's code (Settings → Currencies) re-keys this user's code-keyed preferences so
 * they follow the currency: the PDF digit grouping and the Price Calculator's rates, bridges and
 * commissions. Everything else points at currencies by id. Other workspace members' own copies
 * keep the old code until they set them again. Saves (and so syncs) only what actually changed;
 * the caller re-hydrates the Price Calculator store.
 */
export function renameCurrencyCodeInSettings(from: string, to: string) {
 if (typeof window === 'undefined' || !from || !to || from === to) return;
 const grouping = getStoredNumberGrouping();
 if (from in grouping) {
  grouping[to] = grouping[from];
  delete grouping[from];
  saveNumberGrouping(grouping);
 }
 const priceCalculator = renameCurrencyInPriceCalculator(getStoredPriceCalculator(), from, to);
 if (priceCalculator) savePriceCalculator(priceCalculator);
}
// The ledger export dialog's "round the final balance" step: the suggested closing figure is the
// nearest multiple of this. The last pick is remembered for every later export; per-user
// (sharedTableSettings) like the other personal PDF preferences.
export const pdfRoundStepStorageKey = 'arkam:pdf-round-step';
export const pdfRoundSteps = [50, 100] as const;
export function getStoredPdfRoundStep(): number {
 if (typeof window === 'undefined') return pdfRoundSteps[0];
 try {
  const stored = Number(window.localStorage.getItem(pdfRoundStepStorageKey));
  return (pdfRoundSteps as readonly number[]).includes(stored) ? stored : pdfRoundSteps[0];
 } catch {
  return pdfRoundSteps[0];
 }
}
export function savePdfRoundStep(step: number) {
 if (typeof window === 'undefined') return;
 try {
  window.localStorage.setItem(pdfRoundStepStorageKey, String(step));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}
// Description strings the user has dismissed from the transaction description
// autocomplete dropdown (via its per-suggestion "x"). Suggestions are derived live
// from past transactions, so exclusions are tracked separately rather than deleting
// anything; stored lowercased/trimmed since that's how suggestions are matched/deduped.
export const descriptionSuggestionExclusionsStorageKey = 'arkam:tx-description-suggestion-exclusions';

export function getStoredDescriptionSuggestionExclusions(): Set<string> {
 if (typeof window === 'undefined') return new Set();
 try {
  const raw = window.localStorage.getItem(descriptionSuggestionExclusionsStorageKey);
  const parsed = raw ? JSON.parse(raw) : [];
  return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
 } catch {
  return new Set();
 }
}

export function saveDescriptionSuggestionExclusions(excluded: Set<string>) {
 try {
  window.localStorage.setItem(descriptionSuggestionExclusionsStorageKey, JSON.stringify(Array.from(excluded)));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}

// Ledger and transactions search+date filter bars. Previously pure in-memory zustand
// state (reset on every refresh); now persisted so a user's last filter follows them
// across devices via the per-user settings sync.
const searchTagKinds: readonly SearchTagKind[] = ['client', 'amount', 'description', 'currency'];
// Tags come back from storage / the settings sync, so anything malformed is dropped rather
// than trusted.
function sanitizeSearchTags(raw: unknown): SearchTag[] {
 if (!Array.isArray(raw)) return [];
 return raw.filter((tag): tag is SearchTag => !!tag && typeof tag === 'object' && searchTagKinds.includes(tag.kind) && typeof tag.value === 'string' && tag.value !== '');
}

// The ledger's filter bar is per client — searching one client's ledger must not carry the
// term over to the next client opened — so this key holds a map of client id → filter.
// Only clients with an active filter are stored. Before the map, this key held one flat
// filter shared by every client; that shape is simply dropped.
export const ledgerFilterStorageKey = 'arkam:ledger-filter';
export const defaultLedgerFilter: LedgerFilterState = {
 search: '',
 wholeWord: false,
 tags: [],
 counterparty: '',
 dateFrom: '',
 dateTo: '',
};
// Whether the filter hides anything (the whole-word toggle alone doesn't).
export function isLedgerFilterActive(filter: LedgerFilterState): boolean {
 return !!(filter.search || filter.tags.length || filter.counterparty || filter.dateFrom || filter.dateTo);
}
export function getStoredLedgerFilters(): Record<string, LedgerFilterState> {
 if (typeof window === 'undefined') return {};
 try {
  const raw = window.localStorage.getItem(ledgerFilterStorageKey);
  const parsed: unknown = raw ? JSON.parse(raw) : null;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || 'search' in parsed) return {};
  const out: Record<string, LedgerFilterState> = {};
  for (const [clientId, value] of Object.entries(parsed as Record<string, Partial<LedgerFilterState>>)) {
   if (!value || typeof value !== 'object') continue;
   out[clientId] = { ...defaultLedgerFilter, ...value, tags: sanitizeSearchTags(value.tags) };
  }
  return out;
 } catch {
  return {};
 }
}
export function saveLedgerFilters(filters: Record<string, LedgerFilterState>) {
 try {
  const active = Object.fromEntries(Object.entries(filters).filter(([, filter]) => isLedgerFilterActive(filter) || filter.wholeWord));
  window.localStorage.setItem(ledgerFilterStorageKey, JSON.stringify(active));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}

export const txFilterStorageKey = 'arkam:tx-filter';
export const defaultTxFilter: TxFilterState = {
 search: '',
 wholeWord: false,
 tags: [],
 dateFrom: '',
 dateTo: '',
};
export function getStoredTxFilter(): TxFilterState {
 if (typeof window === 'undefined') return { ...defaultTxFilter };
 try {
  const raw = window.localStorage.getItem(txFilterStorageKey);
  if (!raw) return { ...defaultTxFilter };
  const parsed = JSON.parse(raw);
  return { ...defaultTxFilter, ...parsed, tags: sanitizeSearchTags(parsed?.tags) };
 } catch {
  return { ...defaultTxFilter };
 }
}
export function saveTxFilter(filter: TxFilterState) {
 try {
  window.localStorage.setItem(txFilterStorageKey, JSON.stringify(filter));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}

// Archive keeps its own search/date filter bar, entirely separate from the Transactions
// table's (see archiveFilter* in transactionsStore.ts) — switching between the two pages
// must not carry one page's search term/date range into the other.
export const archiveFilterStorageKey = 'arkam:archive-filter';
export const defaultArchiveFilter: TxFilterState = {
 search: '',
 wholeWord: false,
 tags: [],
 dateFrom: '',
 dateTo: '',
};
export function getStoredArchiveFilter(): TxFilterState {
 if (typeof window === 'undefined') return { ...defaultArchiveFilter };
 try {
  const raw = window.localStorage.getItem(archiveFilterStorageKey);
  if (!raw) return { ...defaultArchiveFilter };
  const parsed = JSON.parse(raw);
  return { ...defaultArchiveFilter, ...parsed, tags: sanitizeSearchTags(parsed?.tags) };
 } catch {
  return { ...defaultArchiveFilter };
 }
}
export function saveArchiveFilter(filter: TxFilterState) {
 try {
  window.localStorage.setItem(archiveFilterStorageKey, JSON.stringify(filter));
  notifySettingsChanged();
 } catch {
  /* ignore quota / privacy-mode errors */
 }
}

export function getStoredLedgerColumnOrder(clientId: number | null | undefined): LedgerColumnKey[] {
 if (typeof window === 'undefined') return defaultLedgerColumnOrder;
 try {
  // Per-client key first; fall back to the legacy global key so existing orders aren't lost.
  const raw = (clientId ? window.localStorage.getItem(ledgerColumnOrderStorageKeyPrefix + clientId) : null) ?? window.localStorage.getItem(legacyLedgerColumnOrderStorageKey);
  if (!raw) return defaultLedgerColumnOrder;
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.length !== defaultLedgerColumnOrder.length) return defaultLedgerColumnOrder;
  const normalized = parsed.filter((c): c is LedgerColumnKey => defaultLedgerColumnOrder.includes(c as LedgerColumnKey));
  if (normalized.length !== defaultLedgerColumnOrder.length) return defaultLedgerColumnOrder;
  if (new Set(normalized).size !== defaultLedgerColumnOrder.length) return defaultLedgerColumnOrder;
  return normalized;
 } catch {
  return defaultLedgerColumnOrder;
 }
}
