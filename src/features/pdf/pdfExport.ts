import { formatDateValue } from '@/shared/utils/date';
import { chargeAmount } from '@/shared/utils/commission';
import { formatRateValue } from '@/shared/utils/format';
import { transactionTypeLabelKey } from '@/shared/utils/transactionType';
import { isHiddenFromExport, ledgerEntryKey, selectLedgerExportEntries } from '@/features/ledger/utils/ledgerEntries';
import { isZeroMoney } from '@/shared/utils/money';
import type { Client, ClientAccountLedger, ClientLedgerEntry, LedgerColumnKey, PdfColVisibility, PdfSettings, Section, Transaction, TransactionColumnVisibility } from '@/shared/types';
import { formatAmount } from '@/shared/utils/numberFormat';

/** Shared rendering context for the PDF/print HTML builders. */
export type PdfContext = {
 t: (key: string, params?: Record<string, string | number>) => string;
 numLocale: string;
 isRTL: boolean;
 language: string;
 pdfSettings: PdfSettings;
};

/** Standalone HTML document for the Archive PDF export. Ported verbatim. */
export function generateArchiveHtml(ctx: PdfContext, archivedRows: Transaction[], columns: TransactionColumnVisibility): string {
 const { t, numLocale, isRTL, language, pdfSettings } = ctx;
  const esc = (value: string) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);

  // `archivedRows` is expected to already be filtered/sorted exactly like the on-screen archive
  // table (displayedTransactionRows: honours manual drag order, the sort-direction toggle, and
  // any active filters), so the export order/contents match what the user sees pixel-for-pixel.
  const archived = archivedRows;

  // Column set/order mirrors the on-screen archive table (TransactionsSection): visibility is
  // driven by the shared transaction table settings, in the same left-to-right order, with the
  // archive-only "more info" column always appended at the end.
  type ArchiveCol = { key: keyof TransactionColumnVisibility | 'archiveNote'; header: string; isNum?: boolean; cell: (tx: Transaction) => string };
  const allCols: ArchiveCol[] = [
   { key: 'created', header: t('date'), cell: (tx) => formatDateValue(tx.createdAt, pdfSettings.dateFormat) },
   { key: 'description', header: t('transaction_description'), cell: (tx) => esc(tx.description) },
   {
    key: 'accountFrom',
    header: t('transaction_account_from'),
    cell: (tx) =>
     tx.accountFromId
      ? `${esc(tx.clientFromName)} <span style="color:#64748b">${esc(tx.accountFromCurrencyCode)}</span>`
      : `<span class="muted">-</span>`,
   },
   {
    key: 'accountTo',
    header: t('transaction_account_to'),
    cell: (tx) =>
     tx.accountToId
      ? `${esc(tx.clientToName)} <span style="color:#64748b">${esc(tx.accountToCurrencyCode)}</span>`
      : `<span class="muted">-</span>`,
   },
   {
    key: 'amount',
    header: t('transaction_amount'),
    isNum: true,
    cell: (tx) =>
     tx.amount
      ? `${formatAmount(tx.amount, numLocale, tx.currencyCode, { maximumFractionDigits: pdfSettings.decimals })}${pdfSettings.showCurrencySymbol ? ` ${esc(tx.currencySymbol || tx.currencyCode)}` : ''}`
      : '-',
   },
   {
    key: 'charges',
    header: t('charges'),
    isNum: true,
    cell: (tx) => {
     const chargeCells: string[] = [];
     const charge1 = chargeAmount(tx.charges);
     if (charge1) {
      const parts = [`${formatAmount(charge1, numLocale, tx.chargesCurrencyCode)}${tx.chargesCurrencyCode ? ` ${tx.chargesCurrencyCode}` : ''}`];
      if (tx.chargesPayer) parts.push(tx.chargesPayer === 'from' ? tx.clientFromName : tx.chargesPayer === 'to' ? tx.clientToName : '');
      if (tx.chargesDescription) parts.push(tx.chargesDescription);
      chargeCells.push(parts.filter(Boolean).join(' — '));
     }
     const charge2 = chargeAmount(tx.charges2);
     if (charge2) {
      const parts = [`${formatAmount(charge2, numLocale, tx.charges2CurrencyCode)}${tx.charges2CurrencyCode ? ` ${tx.charges2CurrencyCode}` : ''}`];
      if (tx.chargesPayer2) parts.push(tx.chargesPayer2 === 'from' ? tx.clientFromName : tx.chargesPayer2 === 'to' ? tx.clientToName : '');
      if (tx.charges2Description) parts.push(tx.charges2Description);
      chargeCells.push(parts.filter(Boolean).join(' — '));
     }
     return chargeCells.length > 0 ? esc(chargeCells.join(' / ')) : '-';
    },
   },
   {
    key: 'commission',
    header: t('commission'),
    isNum: true,
    cell: (tx) => {
     const parts: string[] = [];
     if (tx.commissionFrom) parts.push(`${tx.clientFromName}: ${tx.commissionFrom.toFixed(2)}%`);
     if (tx.commissionTo) parts.push(`${tx.clientToName}: ${tx.commissionTo.toFixed(2)}%`);
     return esc(parts.length ? parts.join(' — ') : '-');
    },
   },
   { key: 'archiveNote', header: t('archive_more_info'), cell: (tx) => esc(tx.archiveNote) },
  ];
  // archiveNote is the archive-only column and is always shown; the rest follow table visibility.
  const visibleCols = allCols.filter((col) => col.key === 'archiveNote' || columns[col.key]);

  const headerCells = visibleCols.map((col) => `<th${col.isNum ? ' class="num"' : ''}>${esc(col.header)}</th>`).join('');

  const rows = archived
   .map((tx) => `<tr>${visibleCols.map((col) => `<td${col.isNum ? ' class="num"' : ''}>${col.cell(tx)}</td>`).join('')}</tr>`)
   .join('');

  const totals = new Map<string, { code: string; symbol: string; total: number }>();
  for (const tx of archived) {
   if (!tx.amount) continue;
   const key = tx.currencyCode || String(tx.currencyId);
   const existing = totals.get(key);
   if (existing) existing.total += tx.amount;
   else totals.set(key, { code: tx.currencyCode, symbol: tx.currencySymbol, total: tx.amount });
  }
  const totalsHtml = [...totals.values()]
   .map(
    (total) =>
     `<span class="total-item">${formatAmount(total.total, numLocale, total.code, { maximumFractionDigits: pdfSettings.decimals })}${pdfSettings.showCurrencySymbol ? ` <span style="color:#64748b">${esc(total.symbol || total.code)}</span>` : ''}</span>`,
   )
   .join('');

  const dir = isRTL ? 'rtl' : 'ltr';
  const logoUrl = `${typeof window !== 'undefined' ? window.location.origin : ''}/logo/arkam-logo.png`;
  const exportDate = new Date().toLocaleDateString(language);
  const companyNameHtml = pdfSettings.showCompanyName && pdfSettings.companyName.trim() ? `<p class="company-name">${esc(pdfSettings.companyName)}</p>` : '';

  return `<!DOCTYPE html>
<html lang="${language}" dir="${dir}">
<head>
<meta charset="UTF-8">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700&display=swap">
<style>
 /* Without this, Chromium's print/PDF pipeline silently drops all background colors
    (row striping, highlighted cells, meta cards) unless the user manually checks
    "Background graphics" in the print dialog — this forces them to always render. */
 * { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
 body { font-family: ${pdfSettings.fontFamily}; font-size: ${pdfSettings.fontSize}px; color: #1e293b; padding: 32px; }
 .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #1e293b; padding-bottom: 12px; margin-bottom: 20px; }
 .header-left { display: flex; align-items: center; gap: 14px; }
 .brand-logo { height: 54px; width: auto; }
 .header-left h1 { font-size: calc(${pdfSettings.fontSize}px + 8px); font-weight: bold; }
 .header-left .company-name { font-size: calc(${pdfSettings.fontSize}px + 6px); font-weight: bold; color: #1e293b; margin-bottom: 2px; }
 .header-left p { font-size: calc(${pdfSettings.fontSize}px - 1px); color: #64748b; margin-top: 2px; }
 .header-right { text-align: ${isRTL ? 'left' : 'right'}; font-size: calc(${pdfSettings.fontSize}px - 1px); color: #64748b; }
 table { width: 100%; border-collapse: collapse; margin-top: 8px; }
 thead tr { background: #e2e8f0; }
 th { padding: 8px 10px; font-size: ${pdfSettings.headFontSize}px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #1e293b; text-align: center; border-bottom: 2px solid #94a3b8; }
 td { padding: 7px 10px; border-bottom: 1px solid #e2e8f0; text-align: center; }
 tbody tr:nth-child(odd) { background: #f1f5f9; }
 tbody tr:nth-child(even) { background: #ffffff; }
 td.num { font-variant-numeric: tabular-nums; }
 .muted { color: #94a3b8; font-style: italic; }
 .totals { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 20px; margin-top: 16px; padding: 12px 16px; border: 1px solid #e2e8f0; border-radius: 6px; background: #f8fafc; }
 .totals .totals-label { font-size: calc(${pdfSettings.fontSize}px - 2px); text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; font-weight: 600; }
 .totals .total-item { font-weight: 700; font-variant-numeric: tabular-nums; }
 .footer { margin-top: 24px; font-size: calc(${pdfSettings.fontSize}px - 2px); color: #94a3b8; text-align: center; }
 .empty { margin-top: 24px; text-align: center; color: #94a3b8; }
</style>
</head>
<body>
<div class="header">
 <div class="header-left">
  <img class="brand-logo" src="${logoUrl}" alt="Arkam" />
  <div>
   ${companyNameHtml}
   <p>${esc(t('archive_title'))}</p>
  </div>
 </div>
 ${pdfSettings.showGeneratedOn ? `<div class="header-right"><div>${t('export_generated_on')}: ${exportDate}</div></div>` : ''}
</div>
${
 archived.length > 0
  ? `<table>
 <thead>
  <tr>${headerCells}</tr>
 </thead>
 <tbody>
  ${rows}
 </tbody>
</table>
${totalsHtml ? `<div class="totals"><span class="totals-label">${esc(t('archive_totals'))}</span>${totalsHtml}</div>` : ''}`
  : `<div class="empty">${esc(t('archive_empty'))}</div>`
}
${pdfSettings.showFooter ? `<div class="footer">www.arkam.app &middot; ${t('export_generated_on')} ${exportDate}</div>` : ''}
</body>
</html>`;
}

/** Standalone HTML document for the Transactions/Archive table PDF export. Ported verbatim. */
export function generateTransactionsExportHtml(
 ctx: PdfContext,
 params: { section: Section; transactionExportFrom: string; transactionExportTo: string; headers: string[]; rows: string[][] },
): string {
 const { t, isRTL, language, pdfSettings } = ctx;
 const { section, transactionExportFrom, transactionExportTo, headers, rows } = params;
  const esc = (value: string) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);
  const dir = isRTL ? 'rtl' : 'ltr';
  const logoUrl = `${typeof window !== 'undefined' ? window.location.origin : ''}/logo/arkam-logo.png`;
  const exportDate = new Date().toLocaleDateString(language);
  const companyNameHtml = pdfSettings.showCompanyName && pdfSettings.companyName.trim() ? `<p class="company-name">${esc(pdfSettings.companyName)}</p>` : '';
  const rangeLabel = [transactionExportFrom, transactionExportTo].filter(Boolean).join(' → ');
  const headerCells = headers.map((header) => `<th>${esc(header)}</th>`).join('');
  const bodyRows = rows.map((cells) => `<tr>${cells.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('');

  return `<!DOCTYPE html>
<html lang="${language}" dir="${dir}">
<head>
<meta charset="UTF-8">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700&display=swap">
<style>
 /* Without this, Chromium's print/PDF pipeline silently drops all background colors
    (row striping, highlighted cells, meta cards) unless the user manually checks
    "Background graphics" in the print dialog — this forces them to always render. */
 * { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
 body { font-family: ${pdfSettings.fontFamily}; font-size: ${pdfSettings.fontSize}px; color: #1e293b; padding: 32px; }
 .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #1e293b; padding-bottom: 12px; margin-bottom: 20px; }
 .header-left { display: flex; align-items: center; gap: 14px; }
 .brand-logo { height: 54px; width: auto; }
 .header-left h1 { font-size: calc(${pdfSettings.fontSize}px + 8px); font-weight: bold; }
 .header-left .company-name { font-size: calc(${pdfSettings.fontSize}px + 6px); font-weight: bold; color: #1e293b; margin-bottom: 2px; }
 .header-left p { font-size: calc(${pdfSettings.fontSize}px - 1px); color: #64748b; margin-top: 2px; }
 .header-right { text-align: ${isRTL ? 'left' : 'right'}; font-size: calc(${pdfSettings.fontSize}px - 1px); color: #64748b; }
 table { width: 100%; border-collapse: collapse; margin-top: 8px; }
 thead tr { background: #e2e8f0; }
 th { padding: 8px 10px; font-size: ${pdfSettings.headFontSize}px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #1e293b; text-align: center; border-bottom: 2px solid #94a3b8; }
 td { padding: 7px 10px; border-bottom: 1px solid #e2e8f0; text-align: center; }
 tbody tr:nth-child(odd) { background: #f1f5f9; }
 tbody tr:nth-child(even) { background: #ffffff; }
 .footer { margin-top: 24px; font-size: calc(${pdfSettings.fontSize}px - 2px); color: #94a3b8; text-align: center; }
 .empty { margin-top: 24px; text-align: center; color: #94a3b8; }
</style>
</head>
<body>
<div class="header">
 <div class="header-left">
  <img class="brand-logo" src="${logoUrl}" alt="Arkam" />
  <div>
   ${companyNameHtml}
   <p>${esc(section === 'archive' ? t('archive_title') : t('transactions_title'))}${rangeLabel ? ` — ${esc(rangeLabel)}` : ''}</p>
  </div>
 </div>
 ${pdfSettings.showGeneratedOn ? `<div class="header-right"><div>${t('export_generated_on')}: ${exportDate}</div></div>` : ''}
</div>
${
 rows.length > 0
  ? `<table>
 <thead>
  <tr>${headerCells}</tr>
 </thead>
 <tbody>
  ${bodyRows}
 </tbody>
</table>`
  : `<div class="empty">${esc(t('transactions_export_empty'))}</div>`
}
${pdfSettings.showFooter ? `<div class="footer">www.arkam.app &middot; ${t('export_generated_on')} ${exportDate}</div>` : ''}
</body>
</html>`;
}

/** Standalone HTML document for a client-account ledger PDF export. Ported verbatim. */
export function generateLedgerHtml(
 ctx: PdfContext,
 params: {
  ledger: ClientAccountLedger;
  fromDate: string;
  toDate: string;
  colVisibility: PdfColVisibility;
  fromEntryKey?: string | null;
  toEntryKey?: string | null;
  selectionKeys?: string[] | null;
  // Selection exports only: the closing box lists every amount currency's total next to the net
  // change total, instead of the net change alone.
  showCurrencyTotals?: boolean;
  selectedClientForLedger: Client | null;
  transactions: Transaction[];
  ledgerColumnOrder: LedgerColumnKey[];
  // Workspace "Hide rows from PDF" switch: rows flagged pdfHidden are left out of the table.
  pdfRowHidingEnabled?: boolean;
  // Statement exports: print the big closing balance shifted by this difference so the other
  // party has a clean figure to pay — the export dialog's suggestion (suggestRoundedBalance) or
  // whatever the user typed instead. Display only — every row keeps its real running balance.
  finalBalanceDifference?: number | null;
 },
): string {
 const { t, numLocale, isRTL, language, pdfSettings } = ctx;
 const { ledger, fromDate, toDate, colVisibility, fromEntryKey, toEntryKey, selectionKeys, showCurrencyTotals, selectedClientForLedger, transactions, ledgerColumnOrder, pdfRowHidingEnabled = false, finalBalanceDifference = null } = params;
  const esc = (value: string) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);
  const filteredEntries = selectLedgerExportEntries(ledger.entries, { fromDate, toDate, fromEntryKey, toEntryKey, selectionKeys });
  // A selection export is a table of hand-picked rows, not a statement: rows in between are
  // missing, so an opening balance and a balance carried row to row would both be fiction. It
  // shows each row's real ledger balance (when that column is on) and ends in the rows' totals.
  const isSelection = Boolean(selectionKeys);
  // Rows the owner hid from the statement are only left out of what's printed. They stay in
  // filteredEntries so the running balance still walks through them and every shown row (and
  // the closing balance) keeps its real ledger value.
  const shownEntries = filteredEntries.filter((e) => !isHiddenFromExport(e, pdfRowHidingEnabled));

  // Pre-balance includes everything chronologically before the first selected entry
  // (entries before the date range, plus same-range entries skipped by the start picker).
  const firstSelected = filteredEntries[0];
  const cutoffIndex = firstSelected ? ledger.entries.findIndex((e) => ledgerEntryKey(e) === ledgerEntryKey(firstSelected)) : ledger.entries.length;
  const preBalance = ledger.startingBalance + ledger.entries.slice(0, cutoffIndex < 0 ? 0 : cutoffIndex).reduce((sum, e) => sum + e.netChange, 0);

  // Build column definitions respecting user visibility; running_balance is always included
  type ColDef = { key: LedgerColumnKey; header: string; isNum?: boolean; cell: (e: ClientLedgerEntry, runBal: number) => string };
  const allCols: ColDef[] = [
   {
    key: 'created',
    header: t('date'),
    cell: (e) => {
     const iso = e.createdAt.slice(0, 10); // yyyy-mm-dd
     const [y, m, d] = iso.split('-');
     switch (pdfSettings.dateFormat) {
      case 'day-month':
       return `${d}/${m}`;
      case 'month-year':
       return `${m}/${y}`;
      case 'day-month-year-2':
       return `${d}/${m}/${y.slice(2)}`;
      case 'month-day':
       return `${m}/${d}`;
      default:
       return iso; // full yyyy-mm-dd
     }
    },
   },
   { key: 'counterparty', header: t('counterparty'), cell: (e) => e.counterpartyName },
   {
    key: 'direction',
    header: t('direction'),
    cell: (e) => t(e.direction === 'outgoing' ? 'outgoing' : 'incoming'),
   },
   {
    key: 'type',
    header: t('transaction_type'),
    cell: (e) => t(transactionTypeLabelKey(e.type)),
   },
   {
    key: 'amount',
    header: t('amount'),
    isNum: true,
    cell: (e) => {
     const base = `<span class="${e.direction === 'outgoing' ? 'pos' : 'neg'}">${formatAmount(e.amount, numLocale, e.currencyCode, { maximumFractionDigits: pdfSettings.decimals })}${pdfSettings.showCurrencySymbol ? ` ${e.currencySymbol || e.currencyCode}` : ''}</span>`;
     // Color reflects whether the charge is in this account's favor (isChargesPayerThisAccount:
     // they bear it = red, they don't = green). The +/- sign is a different question — whether
     // the charge was added on top of or subtracted from the stated amount to reach the net
     // figure — which is negated on the incoming ('to') side relative to the outgoing ('from')
     // side because of how chargeLedgerEffect folds into the two sides' net-change formulas.
     const chargeLine = (amount: number, isChargesPayerThisAccount: boolean, description: string) => {
      const cls = isChargesPayerThisAccount ? 'neg' : 'pos';
      const chargeAddsToAmount = e.direction === 'outgoing' ? !isChargesPayerThisAccount : isChargesPayerThisAccount;
      const sign = chargeAddsToAmount ? '+' : '−';
      const val = formatAmount(amount, numLocale, e.currencyCode, { maximumFractionDigits: pdfSettings.decimals });
      const desc = description ? `<span class="charges-desc">${esc(description)}</span>` : '';
      return `<div class="charges-line"><span class="${cls}">${sign}${val}</span>${desc}</div>`;
     };
     let result = base;
     if (e.charges > 0 && e.chargeAffectsThisAccount) result += chargeLine(e.charges, e.isChargesPayerThisAccount, e.chargesDescription);
     if (e.charges2 > 0 && e.chargeAffectsThisAccount2) result += chargeLine(e.charges2, e.isChargesPayerThisAccount2, e.charges2Description);
     return result;
    },
   },
   {
    key: 'exchangeRate',
    header: t('exchange_rate'),
    isNum: true,
    cell: (e) => {
     if (e.pendingRate) {
      return '-';
     }
     // Show the actual rate (including 1), matching the on-screen ledger — which renders a
     // reversed (divided) rate as 1/rate. Applies to both transactions and adjustments; only a
     // genuinely unset cross-currency rate (pendingRate, handled above) renders as a dash.
     return formatRateValue(e.exchangeRateReversed ? 1 / e.exchangeRate : e.exchangeRate);
    },
   },
   {
    key: 'commission',
    header: t('commission'),
    isNum: true,
    // Same rendering as the on-screen ledger: a percentage with 2–3 decimals, colored by direction.
    cell: (e) =>
     !e.commission
      ? '-'
      : `<span class="${e.commission < 0 ? 'neg' : 'pos'}">${e.commission.toLocaleString(numLocale, { minimumFractionDigits: 2, maximumFractionDigits: 3 })}%</span>`,
   },
   {
    key: 'netChange',
    header: t('net_change'),
    isNum: true,
    cell: (e) =>
     e.pendingRate ? '-' : `<span class="${e.netChange >= 0 ? 'pos' : 'neg'}">${formatAmount(e.netChange, numLocale, ledger.currencyCode, { maximumFractionDigits: pdfSettings.decimals })}</span>`,
   },
   {
    key: 'runningBalance',
    header: t('running_balance'),
    isNum: true,
    cell: (_e, runBal) => `<span class="${runBal >= 0 ? 'pos' : 'neg'}">${formatAmount(runBal, numLocale, ledger.currencyCode, { maximumFractionDigits: pdfSettings.decimals })}</span>`,
   },
   { key: 'currency', header: t('currency'), cell: (e) => e.currencyCode },
   { key: 'description', header: t('transaction_description'), cell: (e) => e.description ?? '' },
  ];
  const visibleCols = ledgerColumnOrder
   .map((key) => allCols.find((col) => col.key === key))
   .filter((col): col is ColDef => Boolean(col))
   .filter((col) => (col.key === 'runningBalance' && !isSelection) || colVisibility[col.key]);
  // Ensure runningBalance is always present (append if somehow missing from order)
  if (!isSelection && !visibleCols.some((col) => col.key === 'runningBalance')) {
   const rbCol = allCols.find((col) => col.key === 'runningBalance');
   if (rbCol) visibleCols.push(rbCol);
  }
  const colCount = visibleCols.length;

  let runningBal = preBalance;
  const rows = filteredEntries
   .map((e) => {
    runningBal += e.netChange;
    if (isHiddenFromExport(e, pdfRowHidingEnabled)) return '';
    const cells = visibleCols
     .map((col) => {
      const classes = [col.isNum ? 'num' : '', col.key === 'netChange' && pdfSettings.highlightNetChange ? 'hl' : ''].filter(Boolean).join(' ');
      return `<td${classes ? ` class="${classes}"` : ''}>${col.cell(e, isSelection ? e.runningBalance : runningBal)}</td>`;
     })
     .join('');
    return `<tr>${cells}</tr>`;
   })
   .join('');
  const finalBalance = finalBalanceDifference != null ? Math.round((runningBal + finalBalanceDifference) * 100) / 100 : runningBal;

  // Selection totals: amounts are summed per currency (a client's rows can mix currencies);
  // net change is always in the ledger's currency. Rows still awaiting a rate add nothing to
  // the net change, same as the running balance.
  const selectionNetTotal = shownEntries.reduce((sum, e) => sum + (e.pendingRate ? 0 : e.netChange), 0);
  const selectionAmountTotals = new Map<string, { total: number; symbol: string }>();
  for (const e of shownEntries) {
   const bucket = selectionAmountTotals.get(e.currencyCode) ?? { total: 0, symbol: e.currencySymbol || e.currencyCode };
   bucket.total += e.amount;
   selectionAmountTotals.set(e.currencyCode, bucket);
  }
  const totalsRow = isSelection
   ? `<tr class="totals">${visibleCols
      .map((col, index) => {
       const cls = col.isNum ? ' class="num"' : '';
       if (col.key === 'amount') {
        const lines = [...selectionAmountTotals.entries()].map(
         ([code, bucket]) => `<div>${formatAmount(bucket.total, numLocale, code, { maximumFractionDigits: pdfSettings.decimals })}${pdfSettings.showCurrencySymbol ? ` ${esc(bucket.symbol)}` : ''}</div>`,
        );
        return `<td${cls}>${lines.join('')}</td>`;
       }
       if (col.key === 'netChange') {
        return `<td${cls}><span class="${selectionNetTotal >= 0 ? 'pos' : 'neg'}">${formatAmount(selectionNetTotal, numLocale, ledger.currencyCode, { maximumFractionDigits: pdfSettings.decimals })}</span></td>`;
       }
       return `<td${cls}>${index === 0 ? `${esc(t('export_selection_total'))} (${shownEntries.length})` : ''}</td>`;
      })
      .join('')}</tr>`
   : '';
  const fbItem = (label: string, value: number, code: string, symbol: string) =>
   `<span class="fb-item"><span class="fb-label">${esc(label)}</span><span class="fb-value ${value >= 0 ? 'pos' : 'neg'}">${formatAmount(value, numLocale, code, { minimumFractionDigits: pdfSettings.decimals, maximumFractionDigits: pdfSettings.decimals })}${pdfSettings.showCurrencySymbol ? ` ${esc(symbol)}` : ''}</span></span>`;
  const selectionSummaryItems = [
   ...(showCurrencyTotals ? [...selectionAmountTotals.entries()].map(([code, bucket]) => fbItem(`${t('export_selection_amount_total')} ${code}`, bucket.total, code, bucket.symbol)) : []),
   fbItem(t('export_selection_net_total'), selectionNetTotal, ledger.currencyCode, ledger.currencySymbol || ledger.currencyCode),
  ];

  const headerCells = visibleCols.map((col) => `<th${col.isNum ? ' class="num"' : ''}>${col.header}</th>`).join('');

  // "Page 1 of 2" in the printed page's bottom margin. The translation's {{page}}/{{pages}}
  // placeholders become CSS page counters, so the label keeps each language's word order.
  const cssString = (value: string) => `"${value.replace(/["\\]/g, '\\$&')}"`;
  const pageLabelContent = t('pdf_page_of', { page: '\u0001', pages: '\u0002' })
   .split(/(\u0001|\u0002)/)
   .filter(Boolean)
   .map((part) => (part === '\u0001' ? 'counter(page)' : part === '\u0002' ? 'counter(pages)' : cssString(part)))
   .join(' ');

  const dir = isRTL ? 'rtl' : 'ltr';
  const logoUrl = `${typeof window !== 'undefined' ? window.location.origin : ''}/logo/arkam-logo.png`;
  const clientName = selectedClientForLedger?.name ?? '';
  const exportDate = new Date().toLocaleDateString(language);
  const companyNameHtml = pdfSettings.showCompanyName && pdfSettings.companyName.trim() ? `<p class="company-name">${esc(pdfSettings.companyName)}</p>` : '';

  const metaCards = [
   pdfSettings.showMetaClient ? `<div class="meta-card"><div class="label">${t('client')}</div><div class="value">${clientName}</div></div>` : '',
   pdfSettings.showMetaCurrency
    ? `<div class="meta-card"><div class="label">${t('currency')}</div><div class="value">${ledger.currencyName} (${ledger.currencySymbol || ledger.currencyCode})</div></div>`
    : '',
   pdfSettings.showMetaPeriod
    ? `<div class="meta-card"><div class="label">${t('export_period')}</div><div class="value" style="font-size:12px">${fromDate} &rarr; ${toDate}</div></div>`
    : '',
  ].filter(Boolean);
  const metaColCount = metaCards.length;

  // Sticky note: a per-ledger free-text note, shown only when the user opted it into the PDF.
  // Newlines are preserved (white-space: pre-wrap) so multi-line notes keep their shape.
  const noteHtml =
   ledger.noteShowInPdf && ledger.note.trim()
    ? `<div class="sticky-note"><div class="note-label">${esc(t('ledger_note_title'))}</div><div class="note-body">${esc(ledger.note)}</div></div>`
    : '';

  return `<!DOCTYPE html>
<html lang="${language}" dir="${dir}">
<head>
<meta charset="UTF-8">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700&display=swap">
<style>
 /* Without this, Chromium's print/PDF pipeline silently drops all background colors
    (row striping, highlighted cells, meta cards) unless the user manually checks
    "Background graphics" in the print dialog — this forces them to always render. */
 * { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
 body { font-family: ${pdfSettings.fontFamily}; font-size: ${pdfSettings.fontSize}px; color: #1e293b; padding: 32px; }
 .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #1e293b; padding-bottom: 12px; margin-bottom: 20px; }
 .header-left { display: flex; align-items: center; gap: 14px; }
 .brand-logo { height: 54px; width: auto; }
 .header-left h1 { font-size: calc(${pdfSettings.fontSize}px + 8px); font-weight: bold; }
 .header-left .company-name { font-size: calc(${pdfSettings.fontSize}px + 6px); font-weight: bold; color: #1e293b; margin-bottom: 2px; }
 .header-left p { font-size: calc(${pdfSettings.fontSize}px - 1px); color: #64748b; margin-top: 2px; }
 .header-left .brand-url { font-size: calc(${pdfSettings.fontSize}px - 3px); color: #94a3b8; margin-top: 1px; }
 .header-right { text-align: ${isRTL ? 'left' : 'right'}; font-size: calc(${pdfSettings.fontSize}px - 1px); color: #64748b; }
 .meta { display: grid; grid-template-columns: repeat(${metaColCount || 1}, 1fr); gap: 12px; margin-bottom: 20px; }
 .meta-card { border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 14px; background: #f8fafc; }
 .meta-card .label { font-size: calc(${pdfSettings.fontSize}px - 2px); text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; }
 .meta-card .value { font-size: calc(${pdfSettings.fontSize}px + 2px); font-weight: bold; margin-top: 4px; }
 .pos { color: #059669; }
 .neg { color: #dc2626; }
 .pre-balance { display: flex; justify-content: flex-start; align-items: center; gap: 10px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 14px; border-bottom-left-radius: 0; border-bottom-right-radius: 0; border-bottom: none; }
 .pre-balance .pb-label { font-size: calc(${pdfSettings.fontSize}px - 1px); text-transform: uppercase; letter-spacing: 0.05em; color: #475569; font-weight: 600; }
 .pre-balance .pb-value { font-size: calc(${pdfSettings.fontSize}px + 2px); font-weight: bold; font-variant-numeric: tabular-nums; }
 table { width: 100%; border-collapse: collapse; margin-top: 8px; }
 thead tr { background: #e2e8f0; }
 /* nowrap: a header like "الرصيد التراكمي" or an amount like "2,000,000 AED" must stay on one
    line — the columns size to their content instead. A table wider than the page is shrunk to
    fit by Chromium's print scaling rather than wrapped. */
 th { padding: 8px 10px; font-size: ${pdfSettings.headFontSize}px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #1e293b; text-align: center; border-bottom: 2px solid #94a3b8; white-space: nowrap; }
 td { padding: 7px 10px; border-bottom: 1px solid #e2e8f0; text-align: center; white-space: nowrap; }
 tbody tr:nth-child(odd) { background: #f1f5f9; }
 tbody tr:nth-child(even) { background: #ffffff; }
 td.num { font-variant-numeric: tabular-nums; }
 th.num { }
 td.hl { background: #eff6ff; }
 tr:last-child td { border-bottom: none; }
 /* The totals row sits in tbody, not tfoot: Chromium repeats a tfoot at the bottom of every
    printed page, and the totals belong only after the last row. */
 tbody tr.totals td { background: #e2e8f0; border-top: 2px solid #94a3b8; font-weight: 700; font-variant-numeric: tabular-nums; }
 tbody tr.totals, .final-balance { break-inside: avoid; }
 .final-balance .fb-item { display: inline-flex; align-items: center; gap: 10px; }
 /* Explicit margins: the page number lives in the bottom margin, which a zero margin would erase. */
 @page { margin: 10mm 10mm 12mm; @bottom-center { content: ${pageLabelContent}; font-family: ${pdfSettings.fontFamily}; font-size: 9px; color: #94a3b8; } }
 .final-balance { display: flex; justify-content: center; align-items: center; gap: 16px; margin-top: 16px; padding: 12px 20px; border: 2px solid #1e293b; border-radius: 6px; background: #f8fafc; }
 .final-balance .fb-label { font-size: calc(${pdfSettings.fontSize}px + 1px); font-weight: 700; color: #1e293b; }
 .final-balance .fb-value { font-size: calc(${pdfSettings.fontSize}px + 2px); font-weight: 700; font-variant-numeric: tabular-nums; }
 .footer { margin-top: 24px; font-size: calc(${pdfSettings.fontSize}px - 2px); color: #94a3b8; text-align: center; }
 .charges-line { display: flex; align-items: center; justify-content: center; gap: 4px; font-size: calc(${pdfSettings.fontSize}px - 1px); font-weight: 600; margin-top: 2px; }
 .charges-desc { font-weight: 400; font-style: italic; color: #94a3b8; }
 .sticky-note { background: #fef9c3; border: 1px solid #fde047; border-${isRTL ? 'right' : 'left'}: 4px solid #eab308; border-radius: 6px; padding: 10px 14px; margin-bottom: 20px; }
 .sticky-note .note-label { font-size: calc(${pdfSettings.fontSize}px - 2px); text-transform: uppercase; letter-spacing: 0.05em; color: #a16207; font-weight: 700; margin-bottom: 4px; }
 .sticky-note .note-body { font-size: ${pdfSettings.fontSize}px; color: #422006; white-space: pre-wrap; word-break: break-word; }
</style>
</head>
<body>
<div class="header">
 <div class="header-left">
  <img class="brand-logo" src="${logoUrl}" alt="Arkam" />
  <div>
   ${companyNameHtml}
   <p>${t('client_ledger_statement')}${isSelection ? ` — ${esc(t('export_selection_subtitle'))}` : ''}</p>
   <p class="brand-url">www.arkam.app</p>
  </div>
 </div>
 ${pdfSettings.showGeneratedOn ? `<div class="header-right"><div>${t('export_generated_on')}: ${exportDate}</div></div>` : ''}
</div>
${metaColCount > 0 ? `<div class="meta">${metaCards.join('')}</div>` : ''}
${noteHtml}
${pdfSettings.showPreBalance && !isSelection ? `<div class="pre-balance"><span class="pb-label">${t('export_pre_balance')}</span><span class="pb-value ${preBalance >= 0 ? 'pos' : 'neg'}">${formatAmount(preBalance, numLocale, ledger.currencyCode, { maximumFractionDigits: pdfSettings.decimals })}${pdfSettings.showCurrencySymbol ? ` ${ledger.currencySymbol || ledger.currencyCode}` : ''}</span></div>` : ''}
<table${pdfSettings.showPreBalance && !isSelection ? ' style="margin-top:0;border-top:1px solid #e2e8f0"' : ''}>
 <thead>
  <tr>${headerCells}</tr>
 </thead>
 <tbody>
  ${rows}${totalsRow}
 </tbody>
</table>
${
 isSelection
  ? `<div class="final-balance" style="flex-wrap:wrap;column-gap:40px;row-gap:8px">${selectionSummaryItems.join('')}</div>`
  : `<div class="final-balance">
 <span class="fb-value ${finalBalance >= 0 ? 'pos' : 'neg'}">${formatAmount(Math.abs(finalBalance), numLocale, ledger.currencyCode, { minimumFractionDigits: pdfSettings.decimals, maximumFractionDigits: pdfSettings.decimals })}${pdfSettings.showCurrencySymbol ? ` ${ledger.currencySymbol || ledger.currencyCode}` : ''}</span>
 <span class="fb-label">${isZeroMoney(finalBalance) ? t('pdf_balance_zero') : finalBalance < 0 ? t('pdf_balance_ours') : t('pdf_balance_theirs')}</span>
</div>`
}
${pdfSettings.showFooter ? `<div class="footer">www.arkam.app &middot; ${t('export_generated_on')} ${exportDate}</div>` : ''}
</body>
</html>`;
}

/**
 * Runs inside the printed overview document so a balance card doesn't split across two pages.
 * A card that would have to shrink below TWO_COLUMNS_BELOW in one column first goes "wide":
 * full width, with its rows in two columns. Then any card still too tall is shrunk (by
 * lowering its --s scale) until it fits on one page.
 * A card in the first row has to fit under the page-1 header, and one in the last row has to
 * leave room for the footer. The page is a US Letter sheet (279.4mm, the shorter of Letter
 * and A4) less the 10mm @page margins, so it fits either paper. It runs again on load, when
 * web fonts finish loading and right before printing, since each can change the heights.
 */
const OVERVIEW_FIT_SCRIPT = `<script>
(function () {
 var PAGE_HEIGHT = (279.4 - 20) * 96 / 25.4 - 6;
 var TWO_COLUMNS_BELOW = 0.6;
 // Smaller than this is unreadable on paper; a card that would need it breaks across pages instead.
 var MIN_SCALE = 0.35;
 // The height each card may take: a page, less the header above the first row and the footer below the last.
 function targets(grid, cards) {
  var bodyRect = document.body.getBoundingClientRect();
  var gridRect = grid.getBoundingClientRect();
  var above = gridRect.top - bodyRect.top;
  var below = bodyRect.bottom - gridRect.bottom;
  var tops = cards.map(function (card) { return card.getBoundingClientRect().top; });
  var firstTop = Math.min.apply(null, tops);
  var lastTop = Math.max.apply(null, tops);
  return tops.map(function (top) {
   return PAGE_HEIGHT - (top - firstTop < 1 ? above : 0) - (lastTop - top < 1 ? below : 0);
  });
 }
 function fit() {
  var grid = document.querySelector('.grid');
  if (!grid) return;
  var cards = Array.prototype.slice.call(grid.querySelectorAll('.card'));
  if (!cards.length) return;
  cards.forEach(function (card) {
   card.style.setProperty('--s', '1');
   card.style.breakInside = '';
   card.classList.remove('wide');
  });
  var limits = targets(grid, cards);
  cards.forEach(function (card, i) {
   if (card.getBoundingClientRect().height * TWO_COLUMNS_BELOW > limits[i]) card.classList.add('wide');
  });
  // A wide card takes a row of its own, which moves the cards around it, so measure again.
  limits = targets(grid, cards);
  cards.forEach(function (card, i) {
   var target = limits[i];
   var scale = 1;
   var height = card.getBoundingClientRect().height;
   for (var step = 0; step < 8 && height > target && scale > MIN_SCALE; step++) {
    scale = Math.max(MIN_SCALE, scale * (target / height) * 0.99);
    card.style.setProperty('--s', String(scale));
    height = card.getBoundingClientRect().height;
   }
   // Too long even at the smallest size: it will split anyway, so let it start right where it
   // is instead of being pushed whole to the next page and leaving a gap behind it.
   if (height > target) card.style.breakInside = 'auto';
  });
 }
 fit();
 window.addEventListener('load', fit);
 window.addEventListener('beforeprint', fit);
 if (document.fonts) {
  document.fonts.ready.then(fit);
  document.fonts.addEventListener('loadingdone', fit);
 }
})();
</script>`;

/** One overview balance card, flattened to plain data for the PDF/print builder. */
export type OverviewPdfCard = {
 orgName: string;
 currencyCode: string;
 currencySymbol: string;
 isMain: boolean;
 total: number;
 // The card's own FX rate to the main currency, or null when unset / not applicable.
 rate: number | null;
 // When true (and a rate is set), render the card's "flipped" face: client balances and total
 // converted to the main currency, matching the converted view shown on screen.
 flipped?: boolean;
 clients: { clientName: string; balance: number }[];
};

/** Standalone HTML document for printing selected overview balance cards. */
export function generateOverviewCardsHtml(ctx: PdfContext, params: { cards: OverviewPdfCard[]; mainCode: string; mainSymbol: string }): string {
 const { t, numLocale, isRTL, language, pdfSettings } = ctx;
 const { cards, mainCode, mainSymbol } = params;
 const esc = (value: string) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string);
 // Overview cards show whole-number balances on screen, so match that here.
 const fmt = (n: number, currencyCode: string = mainCode) => formatAmount(n, numLocale, currencyCode, { maximumFractionDigits: 0 });
 const sign = (n: number) => (n >= 0 ? 'pos' : 'neg');

 const dir = isRTL ? 'rtl' : 'ltr';
 const logoUrl = `${typeof window !== 'undefined' ? window.location.origin : ''}/logo/arkam-logo.png`;
 const exportDate = new Date().toLocaleDateString(language);
 const companyNameHtml = pdfSettings.showCompanyName && pdfSettings.companyName.trim() ? `<p class="company-name">${esc(pdfSettings.companyName)}</p>` : '';

 const cardHtml = cards
  .map((card) => {
   const symbol = card.currencySymbol || card.currencyCode;
   // A flipped card shows everything already converted to the main currency; the footer then
   // notes the rate and the original-currency total for provenance. A non-flipped card shows
   // original values with the converted total appended as a footer (when a rate is set).
   const flip = !card.isMain && card.flipped === true && card.rate != null;
   const rate = card.rate;
   const headSymbol = flip ? mainSymbol : symbol;
   const clientRows = card.clients
    .map((c) => {
     const bal = flip ? c.balance * (rate as number) : c.balance;
     return `<div class="row"><span class="name">${esc(c.clientName)}</span><span class="bal ${sign(bal)}">${fmt(bal, flip ? mainCode : card.currencyCode)}</span></div>`;
    })
    .join('');
   const totalValue = flip ? card.total * (rate as number) : card.total;
   const totalSymbol = flip ? mainSymbol : symbol;
   let convertedHtml = '';
   if (flip) {
    convertedHtml = `<div class="converted"><span class="rate">1 ${esc(card.currencyCode)} = ${rate} ${esc(mainCode)}</span><span class="conv-total ${sign(card.total)}">${fmt(card.total, card.currencyCode)} ${esc(symbol)}</span></div>`;
   } else {
    const converted = !card.isMain && rate != null ? card.total * rate : null;
    if (converted != null) {
     convertedHtml = `<div class="converted"><span class="rate">1 ${esc(card.currencyCode)} = ${rate} ${esc(mainCode)}</span><span class="conv-total ${sign(converted)}">${fmt(converted)} ${esc(mainSymbol)}</span></div>`;
    }
   }
   return `<div class="card">
 <div class="card-head">
  <span class="org">${esc(card.orgName)}</span>
  <span class="cur">${esc(headSymbol)}</span>
 </div>
 <div class="card-body">${clientRows || `<div class="row muted">${esc(t('overview_no_balances'))}</div>`}</div>
 <div class="card-total">
  <span class="ct-label">${esc(t('overview_card_total'))}</span>
  <span class="ct-value ${sign(totalValue)}">${fmt(totalValue, flip ? mainCode : card.currencyCode)} ${esc(totalSymbol)}</span>
 </div>
 ${convertedHtml}
</div>`;
  })
  .join('');

 return `<!DOCTYPE html>
<html lang="${language}" dir="${dir}">
<head>
<meta charset="UTF-8">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700&display=swap">
<style>
 /* Without this, Chromium's print/PDF pipeline silently drops all background colors
    (row striping, highlighted cells, meta cards) unless the user manually checks
    "Background graphics" in the print dialog — this forces them to always render. */
 * { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
 /* Pinned margins, so the fit script below knows how tall a printed page is. */
 @page { margin: 10mm; }
 body { font-family: ${pdfSettings.fontFamily}; font-size: ${pdfSettings.fontSize}px; color: #1e293b; padding: 32px; }
 /* On screen the popup is laid out at an A4 page's printable width (the narrower of A4 and
    Letter), so the card heights the fit script measures are the heights that will print. */
 @media screen { body { width: 190mm; margin: 0 auto; } }
 .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #1e293b; padding-bottom: 12px; margin-bottom: 20px; }
 .header-left { display: flex; align-items: center; gap: 14px; }
 .brand-logo { height: 54px; width: auto; }
 .header-left .company-name { font-size: calc(${pdfSettings.fontSize}px + 6px); font-weight: bold; color: #1e293b; margin-bottom: 2px; }
 .header-left p { font-size: calc(${pdfSettings.fontSize}px - 1px); color: #64748b; }
 .header-right { text-align: ${isRTL ? 'left' : 'right'}; font-size: calc(${pdfSettings.fontSize}px - 1px); color: #64748b; }
 /* flex-wrap, not CSS grid — Chromium's print/PDF engine paginates a multi-row grid very
    unreliably (rows can end up shifted sideways or clipped when a tall card forces a page
    break), while a wrapped flex layout breaks between cards cleanly. align-items: flex-start
    (not the flex default of stretch) lets each card size to its own content — a short card
    (few clients) stays short rather than being stretched to match a tall neighbor in the same
    row. */
 .grid { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 16px; }
 /* --s is the card's fit-to-page scale (1 = normal size). Every font size and padding inside
    a card is multiplied by it, so the fit script at the bottom can shrink a card that is too
    tall to print on one page without touching its width or its neighbours. */
 .card { --s: 1; font-size: calc(${pdfSettings.fontSize}px * var(--s)); flex: 0 0 calc(50% - 8px); max-width: calc(50% - 8px); display: flex; flex-direction: column; border: 1px solid #cbd5e1; border-radius: 6px; overflow: hidden; break-inside: avoid; }
 .card-head { display: flex; justify-content: space-between; align-items: center; gap: calc(8px * var(--s)); background: #f1f5f9; border-bottom: 1px solid #e2e8f0; padding: calc(8px * var(--s)) calc(12px * var(--s)); }
 .card-head .org { font-size: calc(${pdfSettings.headFontSize}px * var(--s)); text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; font-weight: 600; }
 .card-head .cur { font-size: calc(${pdfSettings.headFontSize}px * var(--s)); font-weight: 700; }
 .card-body { padding: calc(4px * var(--s)) calc(12px * var(--s)); }
 .row { display: flex; justify-content: space-between; align-items: center; gap: calc(12px * var(--s)); padding: calc(5px * var(--s)) 0; border-bottom: 1px solid #f1f5f9; }
 .row:last-child { border-bottom: none; }
 /* A card too long for one column (set by the fit script): full width, rows in two columns. */
 .card.wide { flex-basis: 100%; max-width: 100%; }
 .card.wide .card-body { column-count: 2; column-gap: calc(28px * var(--s)); column-rule: 1px solid #e2e8f0; }
 .card.wide .row { break-inside: avoid; }
 .row .name { color: #334155; }
 .row .bal { font-variant-numeric: tabular-nums; font-weight: 500; }
 .row.muted { color: #94a3b8; font-style: italic; justify-content: center; }
 .card-total { display: flex; justify-content: space-between; align-items: center; gap: calc(12px * var(--s)); background: #f8fafc; border-top: 1px solid #e2e8f0; padding: calc(8px * var(--s)) calc(12px * var(--s)); }
 .card-total .ct-label { font-size: calc((${pdfSettings.fontSize}px - 2px) * var(--s)); text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; font-weight: 600; }
 .card-total .ct-value { font-weight: 700; font-variant-numeric: tabular-nums; }
 .converted { display: flex; justify-content: space-between; align-items: center; gap: calc(12px * var(--s)); background: #eff6ff; border-top: 1px solid #bfdbfe; padding: calc(8px * var(--s)) calc(12px * var(--s)); }
 .converted .rate { font-size: calc((${pdfSettings.fontSize}px - 2px) * var(--s)); color: #2563eb; }
 .converted .conv-total { font-weight: 700; font-variant-numeric: tabular-nums; }
 .pos { color: #059669; }
 .neg { color: #dc2626; }
 .footer { margin-top: 24px; font-size: calc(${pdfSettings.fontSize}px - 2px); color: #94a3b8; text-align: center; }
 .empty { margin-top: 24px; text-align: center; color: #94a3b8; }
</style>
</head>
<body>
<div class="header">
 <div class="header-left">
  <img class="brand-logo" src="${logoUrl}" alt="Arkam" />
  <div>${companyNameHtml}<p>${esc(t('overview_balances_title'))}</p></div>
 </div>
 ${pdfSettings.showGeneratedOn ? `<div class="header-right"><div>${t('export_generated_on')}: ${exportDate}</div></div>` : ''}
</div>
${cards.length > 0 ? `<div class="grid">${cardHtml}</div>` : `<div class="empty">${esc(t('overview_no_balances'))}</div>`}
${pdfSettings.showFooter ? `<div class="footer">www.arkam.app &middot; ${t('export_generated_on')} ${exportDate}</div>` : ''}
${OVERVIEW_FIT_SCRIPT}
</body>
</html>`;
}
