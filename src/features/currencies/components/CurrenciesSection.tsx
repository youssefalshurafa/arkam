'use client';

import { useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useLanguage } from '@/contexts/LanguageContext';
import { useTranslation } from '@/hooks/useTranslation';
import { accountingApi } from '@/lib/accountingApi';
import { confirmDialog } from '@/components/ui/AppDialog';
import { useWorkspaceActions } from '@/features/workspace/hooks/useWorkspaceActions';
import { usePriceCalculatorStore } from '@/features/price-calculator/store/priceCalculatorStore';
import { renameCurrencyCodeInSettings } from '@/shared/lib/localStorage';
import { panelClassName, tableWrapClassName } from '@/shared/styles';
import { CURRENCY_CODE_MAX_LENGTH, isValidCurrencyCode, normalizeCurrencyCode } from '@/shared/utils/currencyCode';
import { currencyCatalogCode } from '@/shared/utils/currencyName';
import type { ClientAccount, Currency, Transaction } from '@/shared/types';

type CurrenciesSectionProps = {
 localizedCurrencies: Currency[];
 enabledCurrencies: Currency[];
 clientAccounts: ClientAccount[];
 transactions: Transaction[];
};

type CurrencyDraft = { code: string; name: string; symbol: string };

const emptyDraft: CurrencyDraft = { code: '', name: '', symbol: '' };
const SYMBOL_MAX_LENGTH = 8;
const NAME_MAX_LENGTH = 60;

const inputClassName = 'rounded border border-border-strong bg-surface px-2 py-1 text-sm text-fg outline-none ring-blue-300 focus:ring';
const formInputClassName = 'w-full rounded border border-border-strong bg-surface px-3 py-2 text-sm text-fg outline-none ring-blue-300 focus:ring';

function PencilIcon() {
 return (
  <svg
   width="12"
   height="12"
   viewBox="0 0 24 24"
   fill="none"
   stroke="currentColor"
   strokeWidth="2"
   strokeLinecap="round"
   strokeLinejoin="round"
   aria-hidden
  >
   <path d="M12 20h9" />
   <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
  </svg>
 );
}

export default function CurrenciesSection({ localizedCurrencies, enabledCurrencies, clientAccounts, transactions }: CurrenciesSectionProps) {
 const { language, isRTL } = useLanguage();
 const { t } = useTranslation(language);
 const { invalidate, setters, setError } = useWorkspaceActions();
 const setCurrencies = setters.setCurrencies;
 const onReload = invalidate;
 const onError = setError;

 const [catalogCurrencyQuery, setCatalogCurrencyQuery] = useState('');
 const [selectedCatalogCurrencyId, setSelectedCatalogCurrencyId] = useState<number | null>(null);

 // Row editor: one currency at a time. Code and symbol for every currency; the name only for a
 // custom one, since a catalog currency's name is the localized one and isn't read from the DB.
 const [editingId, setEditingId] = useState<number | null>(null);
 const [editDraft, setEditDraft] = useState<CurrencyDraft>(emptyDraft);
 const [editError, setEditError] = useState('');
 const [isSavingEdit, setIsSavingEdit] = useState(false);

 const [customDraft, setCustomDraft] = useState<CurrencyDraft>(emptyDraft);
 const [customError, setCustomError] = useState('');
 const [isCreatingCustom, setIsCreatingCustom] = useState(false);

 const availableCurrencies = useMemo(() => localizedCurrencies.filter((currency) => currency.isEnabled !== 1), [localizedCurrencies]);
 const normalizedCatalogCurrencyQuery = catalogCurrencyQuery.trim().toLocaleLowerCase();
 const filteredAvailableCurrencies = useMemo(
  () =>
   availableCurrencies.filter((currency) => {
    if (!normalizedCatalogCurrencyQuery) {
     return true;
    }

    return currency.code.toLocaleLowerCase().includes(normalizedCatalogCurrencyQuery) || currency.name.toLocaleLowerCase().includes(normalizedCatalogCurrencyQuery);
   }),
  [availableCurrencies, normalizedCatalogCurrencyQuery],
 );

 /** The localized message for a code that can't be used, or '' when it's fine. */
 function codeProblem(code: string, ownId: number | null): string {
  if (!isValidCurrencyCode(code)) return t('currency_code_invalid');
  const clash = localizedCurrencies.find((currency) => currency.id !== ownId && currency.code.toUpperCase() === code);
  if (!clash) return '';
  // Typing a catalog code that isn't in use yet: point at the catalog instead of a dead end.
  return clash.isEnabled !== 1 && ownId === null ? t('currency_code_in_catalog', { code }) : t('currency_code_taken', { code });
 }

 function onStartEdit(currency: Currency) {
  setEditingId(currency.id);
  setEditDraft({ code: currency.code, name: currency.name, symbol: currency.symbol || '' });
  setEditError('');
 }

 function onCancelEdit() {
  setEditingId(null);
  setEditDraft(emptyDraft);
  setEditError('');
 }

 async function onSaveEdit(currency: Currency) {
  if (isSavingEdit) return;
  const isCustom = currencyCatalogCode(currency) === null;
  const code = normalizeCurrencyCode(editDraft.code);
  const name = editDraft.name.trim();
  const symbol = editDraft.symbol.trim();

  const problem = codeProblem(code, currency.id) || (isCustom && !name ? t('currency_required') : '');
  if (problem) {
   setEditError(problem);
   return;
  }

  // Send only what changed (the API is partial), so a catalog currency's stored name is never
  // overwritten with the localized one this list carries.
  const patch: { id: number; code?: string; name?: string; symbol?: string } = { id: currency.id };
  if (code !== currency.code) patch.code = code;
  if (isCustom && name !== currency.name) patch.name = name;
  if (symbol !== (currency.symbol || '')) patch.symbol = symbol;
  if (Object.keys(patch).length === 1) {
   onCancelEdit();
   return;
  }

  setIsSavingEdit(true);
  try {
   await accountingApi.updateCurrency(patch);
   if (patch.code) {
    // This user's code-keyed preferences (PDF digit grouping, Price Calculator) follow the rename.
    renameCurrencyCodeInSettings(currency.code, patch.code);
    usePriceCalculatorStore.getState().hydrate();
   }
   setCurrencies((prev) =>
    prev.map((c) =>
     c.id === currency.id
      ? {
         ...c,
         ...(patch.code !== undefined ? { code: patch.code } : {}),
         ...(patch.name !== undefined ? { name: patch.name } : {}),
         ...(patch.symbol !== undefined ? { symbol: patch.symbol } : {}),
        }
      : c,
    ),
   );
   onCancelEdit();
   onError('');
   // Accounts and transactions carry the code too; the refetch brings them in line.
   void onReload();
  } catch (e) {
   setEditError(e instanceof Error ? e.message : t('error_failed_update'));
  } finally {
   setIsSavingEdit(false);
  }
 }

 async function onCreateCustomCurrency(event: FormEvent) {
  event.preventDefault();
  if (isCreatingCustom) return;
  const code = normalizeCurrencyCode(customDraft.code);
  const name = customDraft.name.trim();
  const symbol = customDraft.symbol.trim();

  const problem = !code || !name ? t('currency_required') : codeProblem(code, null);
  if (problem) {
   setCustomError(problem);
   return;
  }

  setIsCreatingCustom(true);
  try {
   const { id } = await accountingApi.createCurrency({ code, name, symbol });
   setCurrencies((prev) => [
    ...prev,
    {
     id,
     code,
     name,
     symbol,
     catalogCode: null,
     isEnabled: 1,
     isMain: prev.some((c) => c.isEnabled === 1 && c.isMain === 1) ? 0 : 1,
     createdAt: new Date().toISOString(),
    },
   ]);
   setCustomDraft(emptyDraft);
   setCustomError('');
   onError('');
   void onReload();
  } catch (e) {
   setCustomError(e instanceof Error ? e.message : t('error_failed_update'));
  } finally {
   setIsCreatingCustom(false);
  }
 }

 async function onEnableCurrency(id: number) {
  try {
   await accountingApi.enableCurrency(id);
   setSelectedCatalogCurrencyId(null);
   setCatalogCurrencyQuery('');
   onError('');
   await onReload();
  } catch (e) {
   onError(e instanceof Error ? e.message : t('error_failed_update'));
  }
 }

 async function onDisableCurrency(id: number) {
  const isUsedInClientAccounts = clientAccounts.some((account) => account.currencyId === id);
  const isUsedInTransactions = transactions.some((transaction) => {
   if (transaction.currencyId === id) {
    return true;
   }

   const fromAccount = clientAccounts.find((account) => account.id === transaction.accountFromId);
   const toAccount = clientAccounts.find((account) => account.id === transaction.accountToId);

   return fromAccount?.currencyId === id || toAccount?.currencyId === id;
  });

  const confirmMessage = isUsedInClientAccounts || isUsedInTransactions ? t('currency_disable_confirm_used') : t('currency_disable_confirm');

  if (!(await confirmDialog({ message: confirmMessage, tone: 'danger' }))) {
   return;
  }

  try {
   await accountingApi.disableCurrency(id);
   onError('');
   await onReload();
  } catch (e) {
   onError(e instanceof Error ? e.message : t('error_failed_update'));
  }
 }

 async function onSetMainCurrency(id: number) {
  try {
   await accountingApi.setMainCurrency(id);
   await onReload();
  } catch (e) {
   onError(e instanceof Error ? e.message : t('error_failed_update'));
  }
 }

 const customBadge = <span className="inline-flex shrink-0 items-center rounded bg-info-bg px-1.5 py-0.5 text-[10px] font-semibold text-info-text">{t('currency_custom_badge')}</span>;
 const thClassName = `px-4 py-3 font-semibold ${isRTL ? 'text-right' : 'text-left'}`;

 return (
  <section className="flex flex-col gap-6">
   <div className={panelClassName}>
    <div className="flex items-start justify-between gap-4">
     <div>
      <h2 className="text-xl font-semibold">{t('currencies_title')}</h2>
      <p className="mt-1 text-sm text-fg-muted">{t('currencies_description')}</p>
     </div>
     <div className="rounded border border-blue-100 bg-accent-weak px-4 py-3 text-sm text-accent">{t('currencies_seeded_hint')}</div>
    </div>

    <div className="mt-4 rounded border border-border bg-surface-2 px-4 py-3 text-sm text-fg-muted">{t('currencies_seeded_description')}</div>

    <div className="mt-4 rounded border border-border bg-surface px-4 py-4">
     <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
      <div className="flex-1">
       <label className="block text-sm font-medium text-fg-muted">{t('currency_catalog_title')}</label>
       <input
        value={catalogCurrencyQuery}
        onChange={(event) => {
         setCatalogCurrencyQuery(event.target.value);
         setSelectedCatalogCurrencyId(null);
        }}
        className="mt-2 w-full rounded border border-border-strong px-3 py-2 text-sm outline-none ring-blue-300 focus:ring"
        placeholder={t('currency_catalog_search_placeholder')}
       />
       <div className="mt-2 max-h-64 overflow-y-auto rounded border border-border bg-surface-2">
        {filteredAvailableCurrencies.length > 0 ? (
         filteredAvailableCurrencies.map((currency) => (
          <button
           key={currency.id}
           type="button"
           onClick={() => {
            setSelectedCatalogCurrencyId(currency.id);
            setCatalogCurrencyQuery(`${currency.code} - ${currency.name}`);
           }}
           className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-sm transition ${
            selectedCatalogCurrencyId === currency.id ? 'bg-accent-weak text-accent' : 'text-fg-muted hover:bg-surface'
           }`}
          >
           <span className="font-semibold">{currency.code}</span>
           <span className="flex-1 truncate text-start text-fg-muted">{currency.name}</span>
           {currencyCatalogCode(currency) === null ? customBadge : null}
          </button>
         ))
        ) : (
         <p className="px-3 py-3 text-sm text-fg-faint">{t('currency_catalog_no_match')}</p>
        )}
       </div>
      </div>
      <button
       type="button"
       onClick={() => (selectedCatalogCurrencyId ? void onEnableCurrency(selectedCatalogCurrencyId) : undefined)}
       disabled={!selectedCatalogCurrencyId}
       className="rounded bg-blue-700 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-40"
      >
       {t('currency_add_to_used')}
      </button>
     </div>
     {availableCurrencies.length === 0 ? <p className="mt-3 text-sm text-fg-faint">{t('currency_catalog_empty')}</p> : null}
    </div>

    <form
     onSubmit={(event) => void onCreateCustomCurrency(event)}
     className="mt-4 rounded border border-border bg-surface px-4 py-4"
    >
     <h3 className="text-sm font-medium text-fg-muted">{t('currency_custom_title')}</h3>
     <p className="mt-1 text-xs text-fg-faint">{t('currency_custom_description')}</p>
     <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
      <label className="block sm:w-32">
       <span className="block text-xs font-medium text-fg-muted">{t('currency_code')}</span>
       <input
        value={customDraft.code}
        onChange={(event) => {
         setCustomDraft((draft) => ({ ...draft, code: event.target.value }));
         setCustomError('');
        }}
        maxLength={CURRENCY_CODE_MAX_LENGTH}
        dir="auto"
        autoComplete="off"
        className={`${formInputClassName} mt-1 font-mono uppercase`}
        placeholder={t('currency_code_placeholder')}
       />
      </label>
      <label className="block flex-1">
       <span className="block text-xs font-medium text-fg-muted">{t('currency_name')}</span>
       <input
        value={customDraft.name}
        onChange={(event) => {
         setCustomDraft((draft) => ({ ...draft, name: event.target.value }));
         setCustomError('');
        }}
        maxLength={NAME_MAX_LENGTH}
        dir="auto"
        autoComplete="off"
        className={`${formInputClassName} mt-1`}
        placeholder={t('currency_custom_name_placeholder')}
       />
      </label>
      <label className="block sm:w-24">
       <span className="block text-xs font-medium text-fg-muted">{t('currency_symbol')}</span>
       <input
        value={customDraft.symbol}
        onChange={(event) => setCustomDraft((draft) => ({ ...draft, symbol: event.target.value }))}
        maxLength={SYMBOL_MAX_LENGTH}
        dir="auto"
        autoComplete="off"
        className={`${formInputClassName} mt-1`}
        placeholder={t('currency_symbol_placeholder')}
       />
      </label>
      <button
       type="submit"
       disabled={isCreatingCustom || !customDraft.code.trim() || !customDraft.name.trim()}
       className="rounded bg-accent px-4 py-2 text-sm font-semibold text-accent-contrast transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
      >
       {t('currency_custom_add')}
      </button>
     </div>
     {customError ? <p className="mt-2 text-sm text-bad-text">{customError}</p> : null}
    </form>

    <div className={tableWrapClassName}>
     <table className="w-full text-sm">
      <thead className="bg-surface-hover text-fg-muted">
       <tr>
        <th className={thClassName}>{t('currency_code')}</th>
        <th className={thClassName}>{t('currency_name')}</th>
        <th className={thClassName}>{t('currency_symbol')}</th>
        <th className={thClassName}>{t('main_currency')}</th>
        <th className={thClassName}>{t('actions')}</th>
       </tr>
      </thead>
      <tbody>
       {enabledCurrencies.map((currency) => {
        const catalogCode = currencyCatalogCode(currency);
        const isCustom = catalogCode === null;
        const isEditing = editingId === currency.id;
        const onEditKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
         if (event.key === 'Enter') {
          event.preventDefault();
          void onSaveEdit(currency);
         }
         if (event.key === 'Escape') onCancelEdit();
        };

        return (
         <tr
          key={currency.id}
          className="border-t border-border align-top"
         >
          <td className="px-4 py-3 font-mono font-semibold text-fg">
           {isEditing ? (
            <input
             autoFocus
             value={editDraft.code}
             onChange={(event) => {
              setEditDraft((draft) => ({ ...draft, code: event.target.value }));
              setEditError('');
             }}
             onKeyDown={onEditKeyDown}
             maxLength={CURRENCY_CODE_MAX_LENGTH}
             dir="auto"
             autoComplete="off"
             aria-label={t('currency_code')}
             className={`${inputClassName} w-24 font-mono uppercase`}
            />
           ) : (
            <span className="inline-flex items-baseline gap-2">
             <span>{currency.code}</span>
             {/* A renamed catalog currency: keep its original code in sight. */}
             {catalogCode && catalogCode !== currency.code ? (
              <span
               className="font-sans text-xs font-normal text-fg-faint"
               title={t('currency_catalog_code_hint', { code: catalogCode })}
              >
               {catalogCode}
              </span>
             ) : null}
            </span>
           )}
          </td>
          <td className="px-4 py-3 text-fg-muted">
           {isEditing && isCustom ? (
            <input
             value={editDraft.name}
             onChange={(event) => {
              setEditDraft((draft) => ({ ...draft, name: event.target.value }));
              setEditError('');
             }}
             onKeyDown={onEditKeyDown}
             maxLength={NAME_MAX_LENGTH}
             dir="auto"
             autoComplete="off"
             aria-label={t('currency_name')}
             className={`${inputClassName} w-full min-w-32`}
            />
           ) : (
            <span className="inline-flex items-center gap-2">
             <span>{currency.name}</span>
             {isCustom ? customBadge : null}
            </span>
           )}
           {isEditing && editError ? <p className="mt-1 text-xs font-normal text-bad-text">{editError}</p> : null}
          </td>
          <td className="px-4 py-3 text-fg-muted">
           {isEditing ? (
            <input
             value={editDraft.symbol}
             onChange={(event) => setEditDraft((draft) => ({ ...draft, symbol: event.target.value }))}
             onKeyDown={onEditKeyDown}
             maxLength={SYMBOL_MAX_LENGTH}
             dir="auto"
             autoComplete="off"
             aria-label={t('currency_symbol')}
             placeholder={t('currency_symbol')}
             className={`${inputClassName} w-20`}
            />
           ) : (
            <span>{currency.symbol || '-'}</span>
           )}
          </td>
          <td className="px-4 py-3">
           {currency.isMain === 1 ? (
            <span className="inline-flex items-center rounded bg-good-bg px-2.5 py-0.5 text-xs font-semibold text-good-text">{t('main_currency')}</span>
           ) : (
            <span className="text-fg-faint">-</span>
           )}
          </td>
          <td className="px-4 py-3">
           {isEditing ? (
            <div className="flex flex-wrap gap-2">
             <button
              type="button"
              onClick={() => void onSaveEdit(currency)}
              disabled={isSavingEdit}
              className="rounded border border-green-200 px-3 py-1.5 text-xs font-semibold text-good-text hover:bg-good-bg disabled:cursor-wait disabled:opacity-60"
             >
              {t('client_account_save')}
             </button>
             <button
              type="button"
              onClick={onCancelEdit}
              className="rounded border border-border px-3 py-1.5 text-xs font-semibold text-fg-muted hover:bg-surface-hover"
             >
              {t('cancel')}
             </button>
            </div>
           ) : (
            <div className="flex flex-wrap gap-2">
             <button
              type="button"
              onClick={() => onStartEdit(currency)}
              className="inline-flex items-center gap-1.5 rounded border border-border px-3 py-1.5 text-xs font-semibold text-fg-muted hover:bg-surface-hover"
             >
              <PencilIcon />
              {t('edit')}
             </button>
             <button
              type="button"
              onClick={() => onDisableCurrency(currency.id)}
              className="rounded border border-red-200 px-3 py-1.5 text-xs font-semibold text-bad-text hover:bg-bad-bg"
             >
              {t('currency_remove_from_used')}
             </button>
             {currency.isMain !== 1 ? (
              <button
               type="button"
               onClick={() => onSetMainCurrency(currency.id)}
               className="rounded border border-blue-200 px-3 py-1.5 text-xs font-semibold text-accent hover:bg-accent-weak"
              >
               {t('set_as_main')}
              </button>
             ) : null}
            </div>
           )}
          </td>
         </tr>
        );
       })}
       {enabledCurrencies.length === 0 ? (
        <tr>
         <td
          className="px-4 py-6 text-fg-faint"
          colSpan={5}
         >
          {t('no_used_currencies')}
         </td>
        </tr>
       ) : null}
      </tbody>
     </table>
    </div>
   </div>
  </section>
 );
}
