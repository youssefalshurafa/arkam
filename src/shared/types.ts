export type DbInfo = {
 provider: string;
 host: string;
 port: string;
 database: string;
 schema: string;
 dbPath: string;
 dbDirectory: string;
 supportsDirectoryChange: boolean;
};

export type Organization = {
 id: number;
 name: string;
 createdAt: string;
 updatedAt: string;
};

export type OrganizationForm = {
 id?: number;
 name: string;
};

export type Client = {
 id: number;
 organizationId: number | null;
 organizationName: string | null;
 name: string;
 email: string;
 phone: string;
 address: string;
 // When true, this client's accounts are still selectable as a transaction sender/receiver
 // and show their own balance on the Clients page, but are left out of the pooled totals on
 // the Overview and Organizations pages (e.g. a "me" client used to track personal transfers).
 excludeFromBalance: boolean;
 // Opt-in, niche feature: shows the Commission Distribution report (and its ledger-row
 // "calculate commission between highlighted rows" action) for this client. Off by default
 // for every client — only relevant to specific multi-location agent relationships. The
 // report classifies the client's own transaction descriptions at calculation time; there is
 // no separate pre-configured location list.
 distributionCommissionEnabled: boolean;
 accountCount: number;
 createdAt: string;
 updatedAt: string;
};

export type ClientForm = {
 id?: number;
 organizationId: number | null;
 name: string;
 email: string;
 phone: string;
 address: string;
 excludeFromBalance: boolean;
 distributionCommissionEnabled: boolean;
};


export type NewClientAccountDraft = {
 currencyId: number | null;
 startingBalance: string;
 balanceType: 'debit' | 'credit';
};

export type ClientAccount = {
 id: number;
 clientId: number;
 clientName: string;
 currencyId: number;
 currencyCode: string;
 currencySymbol: string;
 startingBalance: number;
 note: string;
 noteShowInPdf: boolean;
 // Treasury/Cashbox accounts are ordinary client_accounts rows whose owning client is
 // flagged hidden (see SystemClient below) — these three fields let normal account pickers
 // (AccountSearchSelect, buildAccountOptions, etc.) filter them back out via
 // filterRealClientAccounts, since listAllClientAccounts itself no longer excludes them.
 isSystem: boolean;
 systemKind: 'treasury' | 'cashbox' | null;
 ownerUserId: string | null;
 // "Dormant" (حساب راكد): the account is kept in full — ledger, balances, history, exports —
 // but is hidden from the transaction form's from/to pickers via filterActiveClientAccounts,
 // which also drops a client entirely once every one of their accounts is dormant.
 isDormant: boolean;
 createdAt: string;
};

// The hidden Treasury/Cashbox `clients` rows themselves — never part of the normal Client
// list (see listClients' `is_system = FALSE` filter); fetched separately via
// accountingApi.listSystemClients() only by the Treasury feature.
export type SystemClient = {
 id: number;
 // Literal, untranslated "Cashbox - <name>"/"Treasury" — shown as-is wherever this account
 // appears as a normal counterparty (a real client's own ledger, PDF exports, etc.), exactly
 // like any other client name. The Treasury feature's OWN UI should prefer ownerName (below)
 // with a translated "Cashbox — {{name}}" label instead of showing this raw string.
 name: string;
 systemKind: 'treasury' | 'cashbox';
 ownerUserId: string | null;
 // The cashbox owner's actual display name (null for the treasury row, or if the owning
 // user's login was since deleted — see owner_user_id's no-FK rationale in postgres.js).
 ownerName: string | null;
};

// Treasury's cash-on-hand, per currency it holds an account in — deliberately balance-only
// (no entries/counterparty data), so it's safe to show to every role including a `member`,
// who can't otherwise see Treasury's own ledger. See getTreasuryBalance in route.ts.
export type TreasuryBalanceEntry = {
 currencyId: number | null;
 currencyCode: string;
 currencyName: string;
 currencySymbol: string;
 balance: number;
};

export type Currency = {
 id: number;
 /** What the app shows; renameable (TRY shown as "TL"). */
 code: string;
 name: string;
 symbol: string;
 /**
  * The built-in catalog code this row was seeded as, which localized names are looked up by;
  * null for a custom currency. Read it through currencyCatalogCode(): older cached rows lack it.
  */
 catalogCode?: string | null;
 isEnabled: number;
 isMain: number;
 createdAt: string;
};

export type Transaction = {
 id: number;
 accountFromId: number | null;
 clientFromName: string;
 accountFromCurrencyCode: string;
 accountFromCurrencySymbol: string;
 accountToId: number | null;
 clientToName: string;
 accountToCurrencyCode: string;
 accountToCurrencySymbol: string;
 currencyId: number;
 currencyCode: string;
 currencySymbol: string;
 amount: number;
 type: string;
 exchangeRateFrom: number;
 commissionFrom: number;
 exchangeRateTo: number;
 commissionTo: number;
 exchangeRateFromReversed: number;
 exchangeRateToReversed: number;
 charges: number;
 chargesCurrencyId: number | null;
 chargesCurrencyCode: string | null;
 chargesCurrencySymbol: string | null;
 chargesPayer: string;
 chargesExchangeRate: number;
 chargesDescription: string;
 // A second, fully independent charge slot — lets a transaction carry two separate charges at
 // once (e.g. one org-settled charge per side). Mirrors the charges* fields above exactly.
 charges2: number;
 charges2CurrencyId: number | null;
 charges2CurrencyCode: string | null;
 charges2CurrencySymbol: string | null;
 chargesPayer2: string;
 charges2ExchangeRate: number;
 charges2Description: string;
 description: string;
 descriptionFrom: string;
 descriptionTo: string;
 // Exchange (صرف) only: the real settled destination amount when it differs from the computed
 // amount × exchangeRateTo. null means no override (use the computed value).
 exchangeActualAmount: number | null;
 archiveNote: string;
 // Free-text "who the missing side is" for an intentionally one-sided transaction (not a
 // registered client) — see filterDisplayedTransactionRows, which excludes rows with this set
 // from the Archive's missing-party list.
 counterParty: string;
 isArchived: number;
 // User-hidden from the Archive table view — a pure display filter (see
 // filterDisplayedTransactionRows), never affects balances/ledgers.
 archiveHidden: number;
 // Dormant: an earlier revision of the Commission Distribution report tagged transactions
 // against a pre-configured location list. The report now classifies by the transaction's
 // own description at calculation time instead, so this is never set by the UI anymore —
 // kept only so historical rows (and the DB column) don't need a migration.
 distributionLocationId: number | null;
 distributionLocationName: string | null;
 distributionLocationKind: 'receiving' | 'settlement' | null;
 // Position within the day in the sender's (From) and receiver's (To) ledger — see
 // features/ledger/utils/ledgerOrder.ts. null = follow createdAt's time of day. Each side is
 // reordered independently, so dragging a row in one ledger never moves it in the other.
 ledgerPosFrom?: number | null;
 ledgerPosTo?: number | null;
 // Left out of that side's exported ledger statement (PDF/Excel) — per side, so the
 // counterparty's statement still shows it. Only honoured while the workspace's owner-only
 // "Hide rows from PDF" switch is on. Never affects balances.
 pdfHiddenFrom?: boolean;
 pdfHiddenTo?: boolean;
 createdAt: string;
};

export type TransactionTableRow = Transaction;

export type TransactionForm = {
 accountFromId: number | null;
 accountToId: number | null;
 currencyId: number | null;
 amount: string;
 type: string;
 exchangeRateFrom: string;
 commissionFrom: string;
 exchangeRateTo: string;
 commissionTo: string;
 charges: string;
 chargesCurrencyId: number | null;
 chargesPayer: string;
 chargesExchangeRate: string;
 chargesDescription: string;
 // A second, fully independent charge slot — see Transaction.charges2.
 charges2: string;
 charges2CurrencyId: number | null;
 chargesPayer2: string;
 charges2ExchangeRate: string;
 charges2Description: string;
 description: string;
 descriptionFrom: string;
 descriptionTo: string;
 // Exchange (صرف) only: the real settled destination amount, as raw input text ('' = no override).
 exchangeActualAmount: string;
 distributionLocationId: number | null;
 // Free-text "paid to / received from" name for whichever side (from/to) has no registered
 // account — see Transaction.counterParty.
 counterParty: string;
 // Archive-only free-text note — see Transaction.archiveNote. Unused outside section 'archive'.
 archiveNote: string;
};

// Form state for a true archive entry (a historical record from before this database — never
// touches a ledger). Deliberately narrow: no type/rate/commission/charges/split-description,
// since none of that applies. Independent from TransactionForm — see ArchiveEntryForm.tsx.
export type ArchiveEntryForm = {
 accountFromId: number | null;
 accountToId: number | null;
 currencyId: number | null;
 amount: string;
 description: string;
 archiveNote: string;
};

export type TransactionUpdateInput = {
 id: number;
 accountFromId: number | null;
 accountToId: number | null;
 currencyId: number;
 amount: number;
 type: string;
 exchangeRateFrom: number;
 commissionFrom: number;
 exchangeRateTo: number;
 commissionTo: number;
 exchangeRateFromReversed?: number;
 exchangeRateToReversed?: number;
 charges: number;
 chargesCurrencyId: number | null;
 chargesPayer: string;
 chargesExchangeRate: number;
 chargesDescription: string;
 // A second, fully independent charge slot — see Transaction.charges2.
 charges2: number;
 charges2CurrencyId: number | null;
 chargesPayer2: string;
 charges2ExchangeRate: number;
 charges2Description: string;
 description: string;
 descriptionFrom?: string;
 descriptionTo?: string;
 exchangeActualAmount?: number | null;
 archiveNote?: string;
 counterParty?: string;
 distributionLocationId?: number | null;
 createdAt: string;
 // Set once the user has confirmed the reconciliation-lock warning dialog client-side, so
 // the server's backstop check (assertReconciliationNotViolated in db.js) doesn't reject a
 // write the user already explicitly approved. See useReconciliationLocks.ts.
 acknowledgeReconciliationOverride?: boolean;
};

export type TransactionTableDraft = {
 transactionId: number;
 accountFromId: number | null;
 accountToId: number | null;
 currencyId: number | null;
 type: string;
 amount: string;
 exchangeRateFrom: string;
 commissionFrom: string;
 exchangeRateTo: string;
 commissionTo: string;
 charges: string;
 chargesCurrencyId: number | null;
 chargesPayer: string;
 chargesExchangeRate: string;
 chargesDescription: string;
 // A second, fully independent charge slot — see Transaction.charges2.
 charges2: string;
 charges2CurrencyId: number | null;
 chargesPayer2: string;
 charges2ExchangeRate: string;
 charges2Description: string;
 description: string;
 counterParty: string;
 archiveNote: string;
 distributionLocationId: number | null;
 createdDate: string;
};

export type LedgerTransactionDraft = {
 transactionId: number;
 ledgerAccountId: number;
 createdDate: string;
 direction: 'incoming' | 'outgoing';
 counterpartyAccountId: number | null;
 counterParty: string;
 type: string;
 currencyId: number | null;
 amount: string;
 exchangeRate: string;
 exchangeRateReversed?: boolean;
 commission: string;
 description: string;
 charges: string;
 chargesCurrencyId: number | null;
 chargesPayer: string;
 chargesExchangeRate: string;
 chargesDescription: string;
 // A second, fully independent charge slot — see Transaction.charges2.
 charges2: string;
 charges2CurrencyId: number | null;
 chargesPayer2: string;
 charges2ExchangeRate: string;
 charges2Description: string;
 distributionLocationId: number | null;
};

export type ClientLedgerEntry = {
 transactionId: number;
 // This row's position within its day in THIS ledger (see ledgerOrder.ts).
 ledgerPosition?: number;
 // Derived display convenience (type === 'adjustment'), not a separate storage kind —
 // every entry is backed by a real Transaction row. Used only where "Hide expenses"-style
 // filtering is intentional (e.g. CommissionReportModal).
 isAdjustment?: boolean;
 createdAt: string;
 counterpartyName: string;
 counterpartyClientId: number | null;
 // The counterparty's specific ClientAccount id (not just their client id) — a client may have
 // several currency accounts, and the commission-anomaly check needs the exact account-pair
 // relationship, not just "this client" in general. See ledgerAnomalies.ts.
 counterpartyAccountId: number | null;
 // Currency of the counterparty's own account (may differ from this entry's/account's
 // currency in a cross-currency transaction) — shown next to their name in the ledger.
 counterpartyCurrencyCode: string;
 counterpartyCurrencySymbol: string;
 direction: 'incoming' | 'outgoing';
 type: string;
 amount: number;
 currencyCode: string;
 currencySymbol: string;
 exchangeRate: number;
 exchangeRateReversed: boolean;
 // True when the entry's amount is in a different currency than the account and no
 // exchange rate has been entered yet. Such entries show a dash for the rate and are
 // excluded from the running/accumulated balance (netChange forced to 0) until a rate is set.
 pendingRate: boolean;
 commission: number;
 netChange: number;
 runningBalance: number;
 description: string;
 charges: number;
 chargesCurrencyCode: string | null;
 chargesPayer: string;
 chargesExchangeRate: number;
 chargesDescription: string;
 // True when the charge is displayed as reducing this account's balance (shown red with a
 // minus). Derived from the signed ledger effect for this account's side.
 isChargesPayerThisAccount: boolean;
 // Whether the charge touches this account's ledger at all (shown + counted). False for the
 // "off side" of an org-settled charge, which only affects the one named client.
 chargeAffectsThisAccount: boolean;
 // A second, fully independent charge slot — see Transaction.charges2. Same semantics as the
 // charges*/isChargesPayerThisAccount/chargeAffectsThisAccount fields above, evaluated separately.
 charges2: number;
 charges2CurrencyCode: string | null;
 chargesPayer2: string;
 charges2ExchangeRate: number;
 charges2Description: string;
 isChargesPayerThisAccount2: boolean;
 chargeAffectsThisAccount2: boolean;
 // Set when a reconciliation mark sits exactly on this row (the agreed-balance point).
 reconciledMark?: { id: number; balance: number; note: string };
 // True when this row is at or before the account's newest reconciliation (the lock
 // line), so editing/reordering/deleting it triggers a warning.
 isLocked?: boolean;
 // This side's "Hide from PDF" flag (Transaction.pdfHiddenFrom/To). Stored state only — whether
 // exports honour it depends on the workspace switch (see isHiddenFromExport).
 pdfHidden?: boolean;
 // Dormant (see the same fields on Transaction) — never part of netChange/runningBalance.
 distributionLocationId: number | null;
 distributionLocationName: string | null;
 distributionLocationKind: 'receiving' | 'settlement' | null;
};

// A reconciliation mark: the client agreed their balance was correct as of one ledger row
// in one client account. Both `anchorDate` and `lockedTransactionIds` are frozen forever at
// creation time and never re-derived from live data — see reconciliation.ts's
// `isReconciledMember` for exactly how they combine to classify a row as reconciled or not.
export type Reconciliation = {
 id: number;
 accountId: number;
 anchorTransactionId: number;
 // Calendar day (yyyy-mm-dd) the anchor row was on when reconciled.
 anchorDate: string;
 // Fixed set of every transaction id that sat at or before the anchor at creation time.
 lockedTransactionIds: number[];
 balance: number;
 note: string;
 createdAt: string;
};

// A rate/commission anomaly badge, or a pending-exchange-rate warning-list entry (see
// ledgerAnomalies.ts), a user chose to dismiss. `accountId` is which side of the transaction
// this applies to — a single transaction can independently flag on its "from" side and "to"
// side, each belonging to a different account.
export type IgnoredAnomaly = {
 id: number;
 kind: 'rate' | 'commission' | 'pendingRate';
 transactionId: number;
 accountId: number;
 // 'row' dismisses just this row. 'description' additionally accepts this row's rate as normal
 // for other rows carrying the same description — see buildAcceptedRates in ledgerAnomalies.ts.
 // It never switches the check off for the group; a row far from every accepted rate still flags.
 // 'market' (rates only) says the market itself moved: the row becomes confirmed evidence of that
 // move for every other row of its currency pair recorded around the same time — see
 // explainedByMarketMove in ledgerAnomalies.ts.
 scope: 'row' | 'description' | 'market';
 createdAt: string;
};

// One explicit daily FX rate for a (day, organization, currency) group, shared
// verbatim between حصاد اليوم (Today's Harvest, any day via its day-navigator) and
// Overview (always day = today). organizationId null = the "no organization"
// bucket. A day without an explicit row here has no rate of its own — resolveHarvestRate
// does an exact-day lookup only, no fallback to another day, so each day's rate is
// fully isolated (editing one day never changes another, including Overview's "today").
export type HarvestRate = {
 id: number;
 day: string; // yyyy-mm-dd
 organizationId: number | null;
 currencyId: number;
 rate: number;
};

// A currency's configured write-off margin (Settings > Write-off): a balance in that
// currency at or under this magnitude offers a one-click write-off on the Clients page.
// A currency with no row is not represented here — callers fall back to
// SMALL_BALANCE_THRESHOLD (see accountBalances.ts's resolveWriteOffThreshold).
export type WriteOffMargin = {
 id: number;
 currencyId: number;
 threshold: number;
};

export type StickyNoteColor = 'yellow' | 'pink' | 'blue' | 'green' | 'purple';

// A workspace-wide reminder shown on the Transactions and Home pages (see StickyNotesBoard).
export type StickyNote = {
 id: number;
 content: string;
 color: StickyNoteColor;
 createdBy: string | null;
 updatedBy: string | null;
 createdAt: string;
 updatedAt: string;
};

export type ClientAccountLedger = {
 accountId: number;
 currencyName: string;
 currencyCode: string;
 currencySymbol: string;
 startingBalance: number;
 currentBalance: number;
 transactionCount: number;
 // Free-text sticky note attached to this specific client-currency ledger; noteShowInPdf
 // controls whether it appears on the exported PDF statement.
 note: string;
 noteShowInPdf: boolean;
 entries: ClientLedgerEntry[];
};

// One overview balance card: all clients of an organization that hold accounts in
// a given currency, with each client's net balance and the group total.
export type OverviewBalanceGroup = {
 key: string;
 organizationId: number | null;
 organizationName: string | null;
 currencyId: number;
 currencyCode: string;
 currencySymbol: string;
 isMain: boolean;
 clients: Array<{ clientId: number; clientName: string; balance: number }>;
 total: number;
};

export type ImportedTransactionRow = {
 fromName: string;
 toName: string;
 amount: number;
 createdAt: string | null;
 description: string;
 moreInfo: string;
};

export type ImportMappingState = {
 dateColumn: number | null;
 fromColumn: number | null;
 toColumn: number | null;
 amountColumn: number | null;
 descriptionColumn: number | null;
 // Archive imports only: maps to each row's "More info" note (archiveNote).
 moreInfoColumn: number | null;
 currencyId: number | null;
};

export type PendingImportData = {
 fileName: string;
 rows: unknown[][];
 columnOptions: Array<{ index: number; label: string }>;
};

// One reviewable name derived from an imported sheet. Before anything is created
// the user can: rename it, map it to an existing client, assign an organization,
// open extra-currency accounts, or flag it as an expense (e.g. طريق) rather than
// a real client.
export type ImportClientReview = {
 key: string; // normalized original name from the sheet (stable id, matches parsed rows)
 originalName: string;
 isExpense: boolean; // when true this name is an expense marker, not a client
 existingClientId: number | null; // when set, map to this existing client instead of creating one
 existingAccountId: number | null; // which of the existing client's accounts this name feeds
 pendingEntryKey: string | null; // when set, reuse the client being created by another review entry
 targetCurrencyId: number | null; // for new/pending entries: which opened account receives the rows
 name: string; // editable final name when creating a new client
 organizationId: number | null; // org applied to a newly created client
 accountCurrencyIds: number[]; // currency accounts to open for this client (user-controlled)
 currencyId: number | null; // the import currency (used for the transactions themselves); null when no global import currency was chosen
 transactionCount: number; // how many imported rows reference this name
};

// Per-row decision for a sheet row that involves an expense-marked name.
export type ImportRowOverride = {
 mode: 'expense' | 'transaction'; // expense on one client, or a transfer between two
 direction: 'debit' | 'credit'; // expense mode: debit (owes you) or credit (you owe)
 swap: boolean; // transaction mode: swap the sheet's from/to direction
};
export type LedgerColumnKey = 'created' | 'counterparty' | 'direction' | 'type' | 'amount' | 'currency' | 'exchangeRate' | 'commission' | 'netChange' | 'runningBalance' | 'description';
/**
 * The ledger columns whose row-edit control is a plain text/date field — the ones ↑/↓ steps
 * through row by row and ←/→ moves between (see onLedgerEditFieldArrowKey). Deliberately not
 * every editable column: `type` and `currency` edit as native <select>s, where the arrow keys
 * belong to the option list, and `counterparty`/`direction` edit through a picker/toggle with
 * no field to land in.
 */
export type LedgerEditFieldKey = Extract<LedgerColumnKey, 'created' | 'amount' | 'exchangeRate' | 'commission' | 'description'>;
export const LEDGER_EDIT_FIELD_KEYS: readonly LedgerEditFieldKey[] = ['created', 'amount', 'exchangeRate', 'commission', 'description'];
export type TransactionColumnKey = 'created' | 'description' | 'type' | 'accountFrom' | 'accountTo' | 'amount' | 'exchangeRate' | 'charges' | 'commission';
export type DataCache = {
 organizations: Organization[];
 clients: Client[];
 currencies: Currency[];
 transactions: Transaction[];
 clientAccounts: ClientAccount[];
 reconciliations: Reconciliation[];
 ignoredAnomalies: IgnoredAnomaly[];
 harvestRates: HarvestRate[];
 writeOffMargins: WriteOffMargin[];
};
export type PdfColVisibility = Record<LedgerColumnKey, boolean>;
export type StoredLedgerSettings = {
 decimals: number;
 showCurrencySymbol: boolean;
 dateFormat: PdfSettings['dateFormat'];
 highlightNetChange: boolean;
 netChangeHighlightColor: string;
 rowHighlightColor: string;
 rowClickHighlight: boolean;
};
export type TransactionColumnVisibility = Record<TransactionColumnKey, boolean>;

export type TransactionTableSettings = {
 columns: TransactionColumnVisibility;
 dateFormat: PdfSettings['dateFormat'];
};
// Workspace-wide rules for exchange (صرف) transactions. `tolerance` is the maximum the
// entered "actual" destination amount may deviate (in the destination currency) from the
// computed amount × rate before the form blocks submission.
export type ExchangeSettings = {
 tolerance: number;
};
// Per-browser toggle gating the in-app AI features (ledger review, etc). Off by default —
// enabling it means transaction data starts being sent to Google's Gemini API.
export type AiSettings = {
 enabled: boolean;
};
export type PdfSettings = {
 decimals: number;
 fontFamily: string;
 fontSize: number;
 headFontSize: number;
 companyName: string;
 showCompanyName: boolean;
 dateFormat: 'full' | 'day-month' | 'month-year' | 'day-month-year-2' | 'month-day';
 showPreBalance: boolean;
 showMetaClient: boolean;
 showMetaCurrency: boolean;
 showMetaPeriod: boolean;
 showFooter: boolean;
 showGeneratedOn: boolean;
 showCurrencySymbol: boolean;
 highlightNetChange: boolean;
 // Suggested name for exported PDF/Excel files (see features/pdf/exportFileName.ts): the parts in
 // order, each switchable, joined by the separator.
 fileNameParts: Array<{ key: ExportFileNamePart; enabled: boolean }>;
 fileNameSeparator: ' - ' | '_' | ' ';
 fileNameDateStyle: 'iso' | 'dmy';
};
export type ExportFileNamePart = 'type' | 'company' | 'client' | 'currency' | 'range';
// A search box chip (see features/transactions/utils/searchTags.ts for the matching rules).
export type SearchTagKind = 'client' | 'amount' | 'description' | 'currency';
export type SearchTag = { kind: SearchTagKind; value: string };
// Ledger/transactions search+date filter bar state, persisted so a user's last filter
// survives a refresh or a new device instead of resetting to blank every time. The ledger
// keeps one of these per client (see getStoredLedgerFilters).
export type LedgerFilterState = {
 search: string;
 wholeWord: boolean;
 tags: SearchTag[];
 counterparty: string;
 dateFrom: string;
 dateTo: string;
};
export type TxFilterState = {
 search: string;
 wholeWord: boolean;
 tags: SearchTag[];
 dateFrom: string;
 dateTo: string;
};

export type SettingsTab = 'account' | 'team' | 'database' | 'language' | 'appearance' | 'clients' | 'organizations' | 'currencies' | 'danger' | 'pdf' | 'live-rates' | 'treasury' | 'ai' | 'writeoff' | 'review' | 'trash';

export type Section = 'overview' | 'settings' | 'organizations' | 'organization-clients' | 'clients' | 'client-ledger' | 'currencies' | 'transactions' | 'archive' | 'live-rates' | 'price-calculator' | 'treasury' | 'harvest';
export type IconName = 'home' | 'organizations' | 'clients' | 'currencies' | 'transactions' | 'settings' | 'database' | 'auth' | 'archive' | 'rates' | 'calculator' | 'treasury' | 'harvest'
 // Row action-menu icons (ContextMenu items).
 | 'edit' | 'info' | 'copy' | 'eye' | 'eye-off' | 'trash'
 | 'check-circle' | 'x-circle' | 'percent' | 'eraser' | 'highlighter' | 'note' | 'plus'
 | 'arrow-up' | 'arrow-down' | 'arrow-up-to-line' | 'arrow-down-to-line';

// A normalized live FX/gold quote, as returned by the /api/live-rates proxy.
export type LiveRate = {
 code: string;
 buy: number;
 sell: number;
 high: number;
 low: number;
 time: string;
};
export type LiveRatesResponse = { ok: boolean; rates?: LiveRate[]; timestamp?: string; error?: string };
