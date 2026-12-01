/* eslint-disable @typescript-eslint/no-require-imports */
const {
    query,
    withTransaction,
    quoteIdentifier,
    getWorkspaceSchemaName,
    getDatabaseMetadata,
    ensureWorkspaceSchema,
} = require('@/server/postgres');
const { planRestore } = require('@/server/trashPlanner');

function getWorkspaceId(app) {
    const rawWorkspaceId = typeof app?.workspaceId === 'string' ? app.workspaceId.trim() : '';
    return rawWorkspaceId || 'public';
}

async function getSchemaInfo(app) {
    const workspaceId = getWorkspaceId(app);
    const schemaName = await ensureWorkspaceSchema(workspaceId);

    return {
        workspaceId,
        schemaName,
        schema: quoteIdentifier(schemaName),
    };
}

// ---- Trash (soft delete) ------------------------------------------------------------------
//
// Deleting a transaction, client or account stamps deleted_at/deleted_by/delete_batch_id (see
// the soft-delete block in postgres.js) instead of removing the row. Each delete ACTION is one
// trash_batches row, and everything it trashed shares that batch id, so it restores as a unit.
// Rows stay restorable for TRASH_RETENTION_DAYS, then purgeExpiredTrash hard-deletes them.

const TRASH_RETENTION_DAYS = 30;

// SET clause shared by every soft delete. Callers pass [userId, batchId, ...] as $1/$2 and
// always pair it with `AND deleted_at IS NULL`, so a row that is already in the Trash keeps the
// batch (and countdown) of the delete that first put it there.
const TRASH_STAMP = 'deleted_at = NOW(), deleted_by = $1, delete_batch_id = $2';

const TRASH_TRANSACTION_KINDS = ['transaction', 'transactions'];

// Most rows listTrash returns for the Trash's transactions table (newest deletes first).
const TRASH_TABLE_ROW_LIMIT = 5000;

async function createTrashBatch(schema, { kind, label, userId }, executor) {
    const result = await query(
        `INSERT INTO ${schema}.trash_batches (kind, label, deleted_by) VALUES ($1, $2, $3) RETURNING id`,
        [kind, label || '', userId || null],
        executor,
    );
    return result.rows[0].id;
}

// Trashes clients plus exactly what the old ON DELETE CASCADE reached: their accounts, and every
// transaction on either side of those accounts (the counterparty's ledger entries included).
async function trashClientsInBatch(schema, clientIds, userId, batchId, executor) {
    const clients = await query(
        `UPDATE ${schema}.clients SET ${TRASH_STAMP} WHERE id = ANY($3::bigint[]) AND deleted_at IS NULL`,
        [userId || null, batchId, clientIds],
        executor,
    );
    const accounts = await query(
        `UPDATE ${schema}.client_accounts SET ${TRASH_STAMP} WHERE client_id = ANY($3::bigint[]) AND deleted_at IS NULL RETURNING id`,
        [userId || null, batchId, clientIds],
        executor,
    );
    const accountIds = accounts.rows.map((row) => row.id);
    let transactionCount = 0;
    if (accountIds.length) {
        const transactions = await query(
            `UPDATE ${schema}.transactions SET ${TRASH_STAMP}
             WHERE (account_from_id = ANY($3::bigint[]) OR account_to_id = ANY($3::bigint[])) AND deleted_at IS NULL`,
            [userId || null, batchId, accountIds],
            executor,
        );
        transactionCount = transactions.rowCount || 0;
    }
    return { clients: clients.rowCount || 0, accounts: accountIds.length, transactions: transactionCount };
}

// Used by the workspace delete-confirmation flow, so the user can see how much
// data (transactions) a workspace holds before deleting it.
async function countWorkspaceTransactions(app) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(`SELECT COUNT(*)::int AS count FROM ${schema}.transactions WHERE deleted_at IS NULL`);
    return result.rows[0]?.count || 0;
}

// Usage snapshot for a workspace — shown on the super admin's per-user detail page to
// track how actively each account is being used (organizations/clients/transactions
// created, and when they last recorded a transaction).
async function getWorkspaceStats(app) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(`
        SELECT
            (SELECT COUNT(*) FROM ${schema}.organizations)::int AS "organizationCount",
            (SELECT COUNT(*) FROM ${schema}.clients WHERE deleted_at IS NULL)::int AS "clientCount",
            (SELECT COUNT(*) FROM ${schema}.client_accounts WHERE deleted_at IS NULL)::int AS "accountCount",
            (SELECT COUNT(*) FROM ${schema}.transactions WHERE deleted_at IS NULL)::int AS "transactionCount",
            (SELECT MAX(created_at) FROM ${schema}.transactions WHERE deleted_at IS NULL) AS "lastTransactionAt"
    `);
    return (
        result.rows[0] || {
            organizationCount: 0,
            clientCount: 0,
            accountCount: 0,
            transactionCount: 0,
            lastTransactionAt: null,
        }
    );
}

function getSupportedCurrencyCodes() {
    if (typeof Intl.supportedValuesOf === 'function') {
        return Intl.supportedValuesOf('currency');
    }

    return ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'CNY', 'AED', 'SAR', 'MAD'];
}

function getCurrencyDisplayName(code) {
    try {
        if (typeof Intl.DisplayNames === 'function') {
            return new Intl.DisplayNames(['en'], { type: 'currency' }).of(code) || code;
        }
    } catch {
        // ignore
    }

    return code;
}

function getCurrencySymbol(code) {
    try {
        const narrowSymbol = new Intl.NumberFormat('en', {
            style: 'currency',
            currency: code,
            currencyDisplay: 'narrowSymbol',
            minimumFractionDigits: 0,
            maximumFractionDigits: 0,
        }).formatToParts(0).find((part) => part.type === 'currency')?.value;

        if (narrowSymbol) {
            return narrowSymbol;
        }

        const symbol = new Intl.NumberFormat('en', {
            style: 'currency',
            currency: code,
            currencyDisplay: 'symbol',
            minimumFractionDigits: 0,
            maximumFractionDigits: 0,
        }).formatToParts(0).find((part) => part.type === 'currency')?.value;

        return symbol || code;
    } catch {
        return code;
    }
}

// Non-ISO currencies (crypto/stablecoins) that Intl doesn't know about.
const EXTRA_CURRENCIES = [{ code: 'USDT', name: 'Tether (USDT)', symbol: '₮' }];

async function seedCurrenciesForSchema(schema, executor) {
    const isoCurrencies = getSupportedCurrencyCodes().map((code) => ({
        code,
        name: getCurrencyDisplayName(code),
        symbol: getCurrencySymbol(code),
    }));

    const all = [...isoCurrencies, ...EXTRA_CURRENCIES];
    if (all.length) {
        // Single multi-row INSERT rather than one statement per currency: ~160 sequential
        // round-trips to a remote (Neon) Postgres was slow and, on a cold/flaky connection,
        // liable to fail partway — which left the catalog under-seeded. One round-trip is
        // both far faster and atomic. (~160 rows × 3 params is well under Postgres's 65535
        // bound-parameter limit.)
        //
        // ON CONFLICT DO NOTHING (no target, so it covers both the code and the catalog_code
        // unique index) only fills in what's missing: a row that already exists keeps its
        // is_enabled/is_main AND whatever the user edited on it. Matching on catalog_code is what
        // keeps a renamed currency (TRY shown as "TL") from being re-inserted under its old code.
        const valueTuples = [];
        const params = [];
        all.forEach(({ code, name, symbol }, index) => {
            const base = index * 3;
            valueTuples.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 1})`);
            params.push(code, name, symbol);
        });

        await query(
            `
                INSERT INTO ${schema}.currencies (code, name, symbol, catalog_code)
                VALUES ${valueTuples.join(', ')}
                ON CONFLICT DO NOTHING
            `,
            params,
            executor,
        );
    }

    await query(`UPDATE ${schema}.currencies SET is_main = FALSE WHERE is_enabled = FALSE`, [], executor);

    const enabledCount = Number((await query(`SELECT COUNT(*) AS count FROM ${schema}.currencies WHERE is_enabled = TRUE`, [], executor)).rows[0]?.count || 0);
    const enabledMainCount = Number((await query(`SELECT COUNT(*) AS count FROM ${schema}.currencies WHERE is_enabled = TRUE AND is_main = TRUE`, [], executor)).rows[0]?.count || 0);

    if (enabledCount > 0 && enabledMainCount === 0) {
        const setUsdAsMain = await query(`UPDATE ${schema}.currencies SET is_main = TRUE WHERE is_enabled = TRUE AND catalog_code = $1`, ['USD'], executor);

        if (!setUsdAsMain.rowCount) {
            await query(
                `
                    UPDATE ${schema}.currencies
                    SET is_main = TRUE
                    WHERE id = (
                        SELECT id
                        FROM ${schema}.currencies
                        WHERE is_enabled = TRUE
                        ORDER BY LOWER(code) ASC
                        LIMIT 1
                    )
                `,
                [],
                executor,
            );
        }
    }
}

async function getDbInfo(app) {
    const schemaInfo = await getSchemaInfo(app);
    const metadata = getDatabaseMetadata();

    return {
        provider: metadata.provider,
        host: metadata.host,
        port: metadata.port,
        database: metadata.database,
        schema: schemaInfo.schemaName,
        supportsDirectoryChange: false,
        dbDirectory: `${metadata.host}:${metadata.port}/${metadata.database}`,
        dbPath: schemaInfo.schemaName,
    };
}

async function setDbDirectory() {
    throw new Error('Database folders are not used with Postgres. Update DATABASE_URL instead.');
}

async function listOrganizations(app) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(`
        SELECT id, name, created_at AS "createdAt", updated_at AS "updatedAt"
        FROM ${schema}.organizations
        ORDER BY LOWER(name) ASC
    `);
    return result.rows;
}

async function createOrganization(app, organization) {
    if (!organization.name?.trim()) {
        throw new Error('Organization name is required.');
    }

    const { schema } = await getSchemaInfo(app);
    await query(`INSERT INTO ${schema}.organizations (name) VALUES ($1)`, [organization.name.trim()]);
}

async function updateOrganization(app, organization) {
    if (!organization.id) {
        throw new Error('Organization id is required.');
    }

    if (!organization.name?.trim()) {
        throw new Error('Organization name is required.');
    }

    const { schema } = await getSchemaInfo(app);
    await query(`UPDATE ${schema}.organizations SET name = $1, updated_at = NOW() WHERE id = $2`, [organization.name.trim(), organization.id]);
}

async function deleteOrganization(app, organizationId) {
    const { schema } = await getSchemaInfo(app);
    await query(`DELETE FROM ${schema}.organizations WHERE id = $1`, [organizationId]);
}

async function listClients(app) {
    const { schema } = await getSchemaInfo(app);
    // Treasury/Cashbox are ordinary `clients` rows flagged `is_system` (see
    // ensureTreasuryAndCashboxes/listSystemClients) — excluded here unconditionally so they
    // never surface in the Clients page, Organizations grouping, client search/pickers, or
    // any other UI sourced from this list.
    const result = await query(`
        SELECT
            clients.id,
            clients.organization_id AS "organizationId",
            organizations.name AS "organizationName",
            clients.name,
            clients.email,
            clients.phone,
            clients.address,
            clients.exclude_from_balance AS "excludeFromBalance",
            clients.distribution_commission_enabled AS "distributionCommissionEnabled",
            clients.created_at AS "createdAt",
            clients.updated_at AS "updatedAt",
            (
                SELECT COUNT(*)
                FROM ${schema}.client_accounts
                WHERE client_id = clients.id AND deleted_at IS NULL
            )::integer AS "accountCount"
        FROM ${schema}.clients clients
        LEFT JOIN ${schema}.organizations organizations ON organizations.id = clients.organization_id
        WHERE clients.is_system = FALSE AND clients.deleted_at IS NULL
        ORDER BY LOWER(clients.name) ASC
    `);
    return result.rows;
}

async function createClient(app, client) {
    if (!client.name?.trim()) {
        throw new Error('Client name is required.');
    }

    const { schema } = await getSchemaInfo(app);
    const result = await query(
        `
            INSERT INTO ${schema}.clients (organization_id, name, email, phone, address, exclude_from_balance, distribution_commission_enabled)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id
        `,
        [
            client.organizationId || null,
            client.name.trim(),
            client.email?.trim() || '',
            client.phone?.trim() || '',
            client.address?.trim() || '',
            Boolean(client.excludeFromBalance),
            Boolean(client.distributionCommissionEnabled),
        ],
    );

    return result.rows[0]?.id || null;
}

async function updateClient(app, client) {
    if (!client.id) {
        throw new Error('Client id is required.');
    }

    if (!client.name?.trim()) {
        throw new Error('Client name is required.');
    }

    const { schema } = await getSchemaInfo(app);
    await query(
        `
            UPDATE ${schema}.clients
            SET organization_id = $1, name = $2, email = $3, phone = $4, address = $5, exclude_from_balance = $6, distribution_commission_enabled = $7, updated_at = NOW()
            WHERE id = $8 AND deleted_at IS NULL
        `,
        [
            client.organizationId || null,
            client.name.trim(),
            client.email?.trim() || '',
            client.phone?.trim() || '',
            client.address?.trim() || '',
            Boolean(client.excludeFromBalance),
            Boolean(client.distributionCommissionEnabled),
            client.id,
        ],
    );
}

// Moves a client to the Trash together with everything the old hard DELETE cascaded into: its
// accounts and every transaction on either side of them (including the counterparty's entries
// in other clients' ledgers). All of it shares one delete batch, so restoring the client brings
// the whole ledger back exactly as it was. Treasury/Cashbox are refused outright — their
// ON CONFLICT upserts would keep resolving to the trashed row.
async function deleteClient(app, clientId) {
    const { schema } = await getSchemaInfo(app);
    return withTransaction(async (executor) => {
        const existing = await query(
            `SELECT id, name, is_system AS "isSystem" FROM ${schema}.clients WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
            [Number(clientId)],
            executor,
        );
        const row = existing.rows[0];
        if (!row) {
            return { ok: true, batchId: null, count: 0 };
        }
        if (row.isSystem) {
            throw new Error('Treasury and Cashbox cannot be deleted.');
        }
        const batchId = await createTrashBatch(schema, { kind: 'client', label: row.name, userId: app?.userId }, executor);
        const counts = await trashClientsInBatch(schema, [row.id], app?.userId, batchId, executor);
        return { ok: true, batchId, count: counts.transactions };
    });
}

// Danger Zone "delete all clients" — now a single restorable Trash batch. Must never touch
// Treasury/Cashbox (their history outlives any client wipe).
async function deleteAllClients(app) {
    const { schema } = await getSchemaInfo(app);
    return withTransaction(async (executor) => {
        const existing = await query(
            `SELECT id FROM ${schema}.clients WHERE is_system = FALSE AND deleted_at IS NULL FOR UPDATE`,
            [],
            executor,
        );
        const clientIds = existing.rows.map((row) => row.id);
        if (!clientIds.length) {
            return { ok: true, batchId: null, count: 0 };
        }
        const batchId = await createTrashBatch(schema, { kind: 'all_clients', label: '', userId: app?.userId }, executor);
        const counts = await trashClientsInBatch(schema, clientIds, app?.userId, batchId, executor);
        return { ok: true, batchId, count: counts.clients };
    });
}

// A `member`'s cashbox rows are their own private working set; a `member` sees their own
// cashbox's accounts (needed to render its ledger) but never Treasury's account directly
// (its balance isn't member business — Treasury's own page is hidden from members) nor
// another member's cashbox accounts. owner/admin/viewer see everything unfiltered, same as
// any other client account.
async function listAllClientAccounts(app) {
    const { schema } = await getSchemaInfo(app);
    const isMember = app?.role === 'member';
    const result = await query(
        `
            SELECT
                ca.id,
                ca.client_id AS "clientId",
                c.name AS "clientName",
                ca.currency_id AS "currencyId",
                cur.code AS "currencyCode",
                cur.symbol AS "currencySymbol",
                ca.starting_balance AS "startingBalance",
                ca.note AS "note",
                ca.note_show_in_pdf AS "noteShowInPdf",
                c.is_system AS "isSystem",
                c.system_kind AS "systemKind",
                c.owner_user_id AS "ownerUserId",
                ca.is_dormant AS "isDormant",
                ca.created_at AS "createdAt"
            FROM ${schema}.client_accounts ca
            JOIN ${schema}.clients c ON c.id = ca.client_id
            JOIN ${schema}.currencies cur ON cur.id = ca.currency_id
            WHERE ca.deleted_at IS NULL
            ${isMember ? `AND (c.is_system = FALSE OR (c.system_kind = 'cashbox' AND c.owner_user_id = $1))` : ''}
            ORDER BY LOWER(c.name) ASC, cur.code ASC
        `,
        isMember ? [app.userId] : [],
    );
    return result.rows;
}

async function listClientAccounts(app, clientId) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(`
        SELECT
            ca.id,
            ca.client_id AS "clientId",
            c.name AS "clientName",
            ca.currency_id AS "currencyId",
            cur.code AS "currencyCode",
            cur.symbol AS "currencySymbol",
            ca.starting_balance AS "startingBalance",
            ca.note AS "note",
            ca.note_show_in_pdf AS "noteShowInPdf",
            ca.is_dormant AS "isDormant",
            ca.created_at AS "createdAt"
        FROM ${schema}.client_accounts ca
        JOIN ${schema}.clients c ON c.id = ca.client_id
        JOIN ${schema}.currencies cur ON cur.id = ca.currency_id
        WHERE ca.client_id = $1 AND ca.deleted_at IS NULL
        ORDER BY cur.code ASC
    `, [clientId]);
    return result.rows;
}

async function createClientAccount(app, { clientId, currencyId, startingBalance }) {
    if (!clientId || !currencyId) {
        throw new Error('Client and currency are required.');
    }

    // A member opening a new currency account on Treasury (or on another member's cashbox)
    // would hand themselves a ledger they are not allowed to write to elsewhere.
    await assertMemberCanWriteClient(app, clientId);

    const { schema } = await getSchemaInfo(app);
    await assertClientLive(schema, clientId);
    await query(
        `
            INSERT INTO ${schema}.client_accounts (client_id, currency_id, starting_balance)
            VALUES ($1, $2, $3)
            ON CONFLICT (client_id, currency_id) WHERE deleted_at IS NULL DO NOTHING
        `,
        [clientId, currencyId, startingBalance ?? 0],
    );
}

// The hidden Treasury/Cashbox `clients` rows themselves (id/name/kind/owner), NOT the normal
// client collection — kept as a small, separate query rather than a flag added to
// listClients, so "system rows never appear in the normal client list" stays a structural
// fact rather than something every future consumer has to remember to filter. A `member`
// sees Treasury (needed as a transfer counterparty from inside their own cashbox) plus only
// their own cashbox; owner/admin/viewer see Treasury plus every cashbox.
async function listSystemClients(app) {
    const { schema } = await getSchemaInfo(app);
    const isMember = app?.role === 'member';
    // ownerName is the cashbox owner's actual display name (joined from the shared public
    // schema's users table — a plain cross-schema read, same database/connection). Exposed
    // separately from `name` (which stores the literal, untranslated "Cashbox - <name>" the
    // rest of the app shows as a normal counterparty name) so the Treasury feature's own UI
    // can render a properly localized "Cashbox — {{name}}" label instead of that raw string.
    const result = await query(
        `
            SELECT c.id, c.name, c.system_kind AS "systemKind", c.owner_user_id AS "ownerUserId", u.name AS "ownerName"
            FROM ${schema}.clients c
            LEFT JOIN public.users u ON u.id = c.owner_user_id
            WHERE c.is_system = TRUE AND c.deleted_at IS NULL
            ${isMember ? `AND (c.system_kind = 'treasury' OR c.owner_user_id = $1)` : ''}
            ORDER BY CASE WHEN c.system_kind = 'treasury' THEN 0 ELSE 1 END, LOWER(c.name) ASC
        `,
        isMember ? [app.userId] : [],
    );
    return result.rows;
}

// Treasury-only, role-UNfiltered source data — every transaction touching Treasury's
// account(s), plus Treasury's own client_accounts rows. Deliberately bypasses the `isMember`
// row filtering that listAllClientAccounts/listTransactions apply, because this feeds
// getTreasuryBalance's summary-only response in route.ts: the raw rows returned here never
// reach the client, only the derived per-currency balance number does, so it's safe for a
// `member` (who can't otherwise see Treasury's activity) to trigger this read.
async function getTreasuryLedgerData(app) {
    const { schema } = await getSchemaInfo(app);
    // Field list mirrors listAllClientAccounts (L333) exactly, so the result is a drop-in
    // ClientAccount[] for computeClientLedgers with no shape mismatch.
    const accountsResult = await query(`
        SELECT
            ca.id,
            ca.client_id AS "clientId",
            c.name AS "clientName",
            ca.currency_id AS "currencyId",
            cur.code AS "currencyCode",
            cur.symbol AS "currencySymbol",
            ca.starting_balance AS "startingBalance",
            ca.note AS "note",
            ca.note_show_in_pdf AS "noteShowInPdf",
            c.is_system AS "isSystem",
            c.system_kind AS "systemKind",
            c.owner_user_id AS "ownerUserId",
            ca.is_dormant AS "isDormant",
            ca.created_at AS "createdAt"
        FROM ${schema}.client_accounts ca
        JOIN ${schema}.clients c ON c.id = ca.client_id
        JOIN ${schema}.currencies cur ON cur.id = ca.currency_id
        WHERE c.system_kind = 'treasury' AND ca.deleted_at IS NULL
    `);
    // Field list mirrors listTransactions (L752) exactly, minus the isMember filter, scoped to
    // rows touching a Treasury account instead.
    const transactionsResult = await query(`
        SELECT
            t.id,
            t.account_from_id AS "accountFromId",
            COALESCE(c_from.name, '') AS "clientFromName",
            COALESCE(acur_from.code, '') AS "accountFromCurrencyCode",
            COALESCE(acur_from.symbol, '') AS "accountFromCurrencySymbol",
            t.account_to_id AS "accountToId",
            COALESCE(c_to.name, '') AS "clientToName",
            COALESCE(acur_to.code, '') AS "accountToCurrencyCode",
            COALESCE(acur_to.symbol, '') AS "accountToCurrencySymbol",
            t.currency_id AS "currencyId",
            cur.code AS "currencyCode",
            cur.symbol AS "currencySymbol",
            t.amount,
            t.type,
            t.exchange_rate_from AS "exchangeRateFrom",
            t.commission_from AS "commissionFrom",
            t.exchange_rate_to AS "exchangeRateTo",
            t.commission_to AS "commissionTo",
            CASE WHEN t.exchange_rate_from_reversed THEN 1 ELSE 0 END AS "exchangeRateFromReversed",
            CASE WHEN t.exchange_rate_to_reversed THEN 1 ELSE 0 END AS "exchangeRateToReversed",
            t.charges,
            t.charges_currency_id AS "chargesCurrencyId",
            chcur.code AS "chargesCurrencyCode",
            chcur.symbol AS "chargesCurrencySymbol",
            t.charges_payer AS "chargesPayer",
            t.charges_exchange_rate AS "chargesExchangeRate",
            t.charges_description AS "chargesDescription",
            t.charges2,
            t.charges2_currency_id AS "charges2CurrencyId",
            chcur2.code AS "charges2CurrencyCode",
            chcur2.symbol AS "charges2CurrencySymbol",
            t.charges2_payer AS "chargesPayer2",
            t.charges2_exchange_rate AS "charges2ExchangeRate",
            t.charges2_description AS "charges2Description",
            t.description,
            COALESCE(t.description_from, '') AS "descriptionFrom",
            COALESCE(t.description_to, '') AS "descriptionTo",
            t.exchange_actual_amount AS "exchangeActualAmount",
            COALESCE(t.archive_note, '') AS "archiveNote",
            COALESCE(t.counter_party, '') AS "counterParty",
            CASE WHEN t.is_archived THEN 1 ELSE 0 END AS "isArchived",
            CASE WHEN t.archive_hidden THEN 1 ELSE 0 END AS "archiveHidden",
            t.distribution_location_id AS "distributionLocationId",
            dloc.name AS "distributionLocationName",
            dloc.kind AS "distributionLocationKind",
            t.ledger_pos_from AS "ledgerPosFrom",
            t.ledger_pos_to AS "ledgerPosTo",
            t.pdf_hidden_from AS "pdfHiddenFrom",
            t.pdf_hidden_to AS "pdfHiddenTo",
            t.created_at AS "createdAt"
        FROM ${schema}.transactions t
        LEFT JOIN ${schema}.client_accounts ca_from ON ca_from.id = t.account_from_id
        LEFT JOIN ${schema}.clients c_from ON c_from.id = ca_from.client_id
        LEFT JOIN ${schema}.currencies acur_from ON acur_from.id = ca_from.currency_id
        LEFT JOIN ${schema}.client_accounts ca_to ON ca_to.id = t.account_to_id
        LEFT JOIN ${schema}.clients c_to ON c_to.id = ca_to.client_id
        LEFT JOIN ${schema}.currencies acur_to ON acur_to.id = ca_to.currency_id
        JOIN ${schema}.currencies cur ON cur.id = t.currency_id
        LEFT JOIN ${schema}.currencies chcur ON chcur.id = t.charges_currency_id
        LEFT JOIN ${schema}.currencies chcur2 ON chcur2.id = t.charges2_currency_id
        LEFT JOIN ${schema}.distribution_locations dloc ON dloc.id = t.distribution_location_id
        WHERE t.deleted_at IS NULL AND (c_from.system_kind = 'treasury' OR c_to.system_kind = 'treasury')
        ORDER BY t.created_at ASC
    `);
    return { clientAccounts: accountsResult.rows, transactions: transactionsResult.rows };
}

// Lazily bootstraps the workspace-wide Treasury and one Cashbox per non-viewer member.
// Safe to call repeatedly (every Treasury-section visit): both upserts are idempotent, so a
// second call is a cheap no-op / name-refresh rather than a duplicate. `members` is the
// current workspace roster ({ id, name, email, role }[], from authDb.listWorkspaceMembers).
async function ensureTreasuryAndCashboxes(app, { members = [] } = {}) {
    const { schema } = await getSchemaInfo(app);

    return withTransaction(async (client) => {
        const insertTreasury = await query(
            `
                INSERT INTO ${schema}.clients (name, is_system, system_kind)
                VALUES ('Treasury', TRUE, 'treasury')
                ON CONFLICT (system_kind) WHERE system_kind = 'treasury' DO NOTHING
                RETURNING id
            `,
            [],
            client,
        );
        let treasuryId = insertTreasury.rows[0]?.id;
        if (!treasuryId) {
            const existingTreasury = await query(`SELECT id FROM ${schema}.clients WHERE system_kind = 'treasury' LIMIT 1`, [], client);
            treasuryId = existingTreasury.rows[0]?.id;
        }

        if (treasuryId) {
            // Treasury only ever holds the workspace's main currency (see plan/product
            // decision); if no main currency is configured yet, skip silently — retried
            // automatically the next time this is called (e.g. next Treasury-section visit).
            const mainCurrency = await query(
                `SELECT id FROM ${schema}.currencies WHERE is_enabled = TRUE AND is_main = TRUE LIMIT 1`,
                [],
                client,
            );
            const mainCurrencyId = mainCurrency.rows[0]?.id;
            if (mainCurrencyId) {
                await query(
                    `
                        INSERT INTO ${schema}.client_accounts (client_id, currency_id, starting_balance)
                        VALUES ($1, $2, 0)
                        ON CONFLICT (client_id, currency_id) WHERE deleted_at IS NULL DO NOTHING
                    `,
                    [treasuryId, mainCurrencyId],
                    client,
                );
            }
        }

        for (const member of members) {
            if (!member?.id || member.role === 'viewer') continue;
            const name = `Cashbox - ${member.name?.trim() || member.email || member.id}`;
            await query(
                `
                    INSERT INTO ${schema}.clients (name, is_system, system_kind, owner_user_id)
                    VALUES ($1, TRUE, 'cashbox', $2)
                    ON CONFLICT (owner_user_id) WHERE system_kind = 'cashbox' DO UPDATE SET name = EXCLUDED.name
                `,
                [name, member.id],
                client,
            );
        }

        return { ok: true, treasuryId };
    });
}

// Idempotently ensures a currency-specific account exists for a Treasury/Cashbox client
// (created lazily on first use from the entry form, exactly like a normal client account),
// returning its id. A `member` may only do this for their own cashbox or for Treasury itself
// (creating the account row is not a balance-affecting write — it starts at 0 — so it's safe
// even though a member can't otherwise touch Treasury directly).
async function ensureSystemAccount(app, { systemClientId, currencyId }) {
    if (!systemClientId || !currencyId) {
        throw new Error('Client and currency are required.');
    }

    const { schema } = await getSchemaInfo(app);
    const clientResult = await query(
        `SELECT id, is_system AS "isSystem", system_kind AS "systemKind", owner_user_id AS "ownerUserId" FROM ${schema}.clients WHERE id = $1`,
        [systemClientId],
    );
    const clientRow = clientResult.rows[0];
    if (!clientRow || !clientRow.isSystem) {
        throw new Error('Not a Treasury/Cashbox account.');
    }
    if (app?.role === 'member') {
        const isOwnCashbox = clientRow.systemKind === 'cashbox' && clientRow.ownerUserId === app.userId;
        const isTreasury = clientRow.systemKind === 'treasury';
        if (!isOwnCashbox && !isTreasury) {
            throw new Error('You do not have permission to modify this cashbox.');
        }
    }

    const result = await query(
        `
            INSERT INTO ${schema}.client_accounts (client_id, currency_id, starting_balance)
            VALUES ($1, $2, 0)
            ON CONFLICT (client_id, currency_id) WHERE deleted_at IS NULL DO UPDATE SET currency_id = EXCLUDED.currency_id
            RETURNING id
        `,
        [systemClientId, currencyId],
    );
    return { accountId: result.rows[0]?.id };
}

async function updateClientAccountStartingBalance(app, { accountId, startingBalance }) {
    if (!accountId) {
        throw new Error('Account id is required.');
    }

    // Real client accounts: unrestricted (any non-viewer, as before). Treasury/Cashbox
    // accounts: only the workspace owner may set the opening balance (product decision —
    // owner/admin can otherwise both operate Treasury day-to-day, but the starting float is
    // owner-controlled).
    await assertOwnerCanWriteSystemStartingBalance(app, accountId);

    const { schema } = await getSchemaInfo(app);
    await query(`UPDATE ${schema}.client_accounts SET starting_balance = $1 WHERE id = $2 AND deleted_at IS NULL`, [startingBalance ?? 0, accountId]);
}

async function assertOwnerCanWriteSystemStartingBalance(app, accountId) {
    const infoById = await resolveSystemAccountInfo(app, [accountId]);
    const info = infoById.get(Number(accountId));
    if (!info?.isSystem) return;
    if (app?.role !== 'owner') {
        throw new Error('Only the workspace owner can change a Treasury/Cashbox opening balance.');
    }
}

async function updateClientAccountNote(app, { accountId, note, noteShowInPdf }) {
    if (!accountId) {
        throw new Error('Account id is required.');
    }

    // The note is rendered on the exported PDF statement (note_show_in_pdf), so this is not a
    // cosmetic field: a member must not be able to write onto Treasury's or another member's
    // cashbox statement.
    await assertMemberCanWriteAccount(app, accountId);

    const { schema } = await getSchemaInfo(app);
    await query(
        `UPDATE ${schema}.client_accounts SET note = $1, note_show_in_pdf = $2 WHERE id = $3 AND deleted_at IS NULL`,
        [note ?? '', Boolean(noteShowInPdf), accountId],
    );
}

// Flips a single account between active and dormant ("حساب راكد"). Purely a visibility flag:
// nothing about the account's ledger, balance or history changes — it just stops being offered
// in the transaction form's account pickers (see filterActiveClientAccounts on the client).
async function updateClientAccountDormant(app, { accountId, isDormant }) {
    if (!accountId) {
        throw new Error('Account id is required.');
    }

    // Same write-scope rule as the note: a member must not be able to hide Treasury's or
    // another member's cashbox account from everyone else's pickers.
    await assertMemberCanWriteAccount(app, accountId);

    const { schema } = await getSchemaInfo(app);
    await query(
        `UPDATE ${schema}.client_accounts SET is_dormant = $1 WHERE id = $2 AND deleted_at IS NULL`,
        [Boolean(isDormant), accountId],
    );
}

// Every account of one client at once — what the client's accounts panel offers as a single
// "mark all dormant" / "bring all back" action, so a client that has stopped trading can be
// taken out of the transaction pickers entirely in one click instead of account by account.
// Deliberately one UPDATE rather than a loop of updateClientAccountDormant calls: the panel
// treats it as a single toggle, so it should not be able to half-apply.
async function updateClientAccountsDormant(app, { clientId, isDormant }) {
    if (!clientId) {
        throw new Error('Client id is required.');
    }

    // Same write-scope rule as the per-account flag, checked once for the owning client.
    await assertMemberCanWriteClient(app, clientId);

    const { schema } = await getSchemaInfo(app);
    await query(
        `UPDATE ${schema}.client_accounts SET is_dormant = $1 WHERE client_id = $2 AND deleted_at IS NULL`,
        [Boolean(isDormant), clientId],
    );
}

async function updateClientAccount(app, { accountId, currencyId, startingBalance }) {
    if (!accountId) {
        throw new Error('Account id is required.');
    }

    // This writes starting_balance too, so it was a way around the owner-only rule that
    // updateClientAccountStartingBalance enforces on Treasury/Cashbox accounts — same guard,
    // same reasoning, applied here so the two paths can't disagree.
    await assertOwnerCanWriteSystemStartingBalance(app, accountId);

    const { schema } = await getSchemaInfo(app);
    await query(
        `UPDATE ${schema}.client_accounts SET currency_id = $1, starting_balance = $2 WHERE id = $3 AND deleted_at IS NULL`,
        [currencyId, startingBalance ?? 0, accountId],
    );
}

// Moves the account to the Trash along with every transaction on either side of it, including
// the counterparty's entries in other clients' ledgers — the same reach the old ON DELETE
// CASCADE had, but restorable as one batch. Gated to owner/admin in route.ts on top of the
// per-row guard here, since it can pull rows out of someone else's ledger.
async function deleteClientAccount(app, accountId) {
    await assertMemberCanWriteAccount(app, accountId);
    const { schema } = await getSchemaInfo(app);
    return withTransaction(async (executor) => {
        const existing = await query(
            `SELECT ca.id, c.name AS "clientName", cur.code AS "currencyCode"
             FROM ${schema}.client_accounts ca
             JOIN ${schema}.clients c ON c.id = ca.client_id
             JOIN ${schema}.currencies cur ON cur.id = ca.currency_id
             WHERE ca.id = $1 AND ca.deleted_at IS NULL
             FOR UPDATE OF ca`,
            [Number(accountId)],
            executor,
        );
        const row = existing.rows[0];
        if (!row) {
            return { ok: true, batchId: null, count: 0 };
        }
        const batchId = await createTrashBatch(schema, { kind: 'client_account', label: `${row.clientName} · ${row.currencyCode}`, userId: app?.userId }, executor);
        await query(
            `UPDATE ${schema}.client_accounts SET ${TRASH_STAMP} WHERE id = $3 AND deleted_at IS NULL`,
            [app?.userId || null, batchId, row.id],
            executor,
        );
        const transactions = await query(
            `UPDATE ${schema}.transactions SET ${TRASH_STAMP}
             WHERE (account_from_id = $3 OR account_to_id = $3) AND deleted_at IS NULL`,
            [app?.userId || null, batchId, row.id],
            executor,
        );
        return { ok: true, batchId, count: transactions.rowCount || 0 };
    });
}

// Re-points every transaction (both the "from" and "to" sides) from one account onto another,
// then leaves the now-empty source account in place. Both accounts must share the same currency:
// the stored per-side exchange rates convert into the original account's currency, so moving to a
// different-currency account would silently corrupt the ledger.
async function moveAccountTransactions(app, { fromAccountId, toAccountId }) {
    const from = Number(fromAccountId);
    const to = Number(toAccountId);
    if (!from || !to) {
        throw new Error('Source and destination accounts are required.');
    }
    if (from === to) {
        throw new Error('Source and destination accounts must be different.');
    }

    const { schema } = await getSchemaInfo(app);
    const accountsResult = await query(
        // Both ends must be live. The source's individually trashed transactions are moved along
        // with its live ones (the UPDATEs below don't filter on deleted_at), so a later restore of
        // one of them lands it on the live destination instead of the emptied source.
        `SELECT id, currency_id AS "currencyId" FROM ${schema}.client_accounts WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`,
        [[from, to]],
    );
    const fromAccount = accountsResult.rows.find((row) => Number(row.id) === from);
    const toAccount = accountsResult.rows.find((row) => Number(row.id) === to);
    if (!fromAccount || !toAccount) {
        throw new Error('One of the selected accounts no longer exists.');
    }
    if (Number(fromAccount.currencyId) !== Number(toAccount.currencyId)) {
        throw new Error('Both accounts must use the same currency.');
    }

    let moved = 0;
    await withTransaction(async (executor) => {
        const fromSide = await query(`UPDATE ${schema}.transactions SET account_from_id = $1 WHERE account_from_id = $2`, [to, from], executor);
        const toSide = await query(`UPDATE ${schema}.transactions SET account_to_id = $1 WHERE account_to_id = $2`, [to, from], executor);
        moved = (fromSide.rowCount || 0) + (toSide.rowCount || 0);
    });

    return { ok: true, moved };
}

async function listCurrencies(app) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(`
        SELECT
            id,
            code,
            name,
            symbol,
            catalog_code AS "catalogCode",
            CASE WHEN is_enabled THEN 1 ELSE 0 END AS "isEnabled",
            CASE WHEN is_main THEN 1 ELSE 0 END AS "isMain",
            created_at AS "createdAt"
        FROM ${schema}.currencies
        ORDER BY LOWER(code) ASC
    `);
    return result.rows;
}

async function enableCurrency(app, currencyId) {
    const { schema } = await getSchemaInfo(app);

    await withTransaction(async (client) => {
        await query(`UPDATE ${schema}.currencies SET is_enabled = TRUE WHERE id = $1`, [currencyId], client);
        const mainCount = Number((await query(`SELECT COUNT(*) AS count FROM ${schema}.currencies WHERE is_enabled = TRUE AND is_main = TRUE`, [], client)).rows[0]?.count || 0);

        if (!mainCount) {
            await query(`UPDATE ${schema}.currencies SET is_main = TRUE WHERE id = $1`, [currencyId], client);
        }
    });
}

async function disableCurrency(app, currencyId) {
    const { schema } = await getSchemaInfo(app);

    await withTransaction(async (client) => {
        await query(`UPDATE ${schema}.currencies SET is_enabled = FALSE, is_main = FALSE WHERE id = $1`, [currencyId], client);
        const mainCount = Number((await query(`SELECT COUNT(*) AS count FROM ${schema}.currencies WHERE is_enabled = TRUE AND is_main = TRUE`, [], client)).rows[0]?.count || 0);

        if (!mainCount) {
            const setUsdAsMain = await query(`UPDATE ${schema}.currencies SET is_main = TRUE WHERE is_enabled = TRUE AND catalog_code = $1`, ['USD'], client);

            if (!setUsdAsMain.rowCount) {
                await query(
                    `
                        UPDATE ${schema}.currencies
                        SET is_main = TRUE
                        WHERE id = (
                            SELECT id
                            FROM ${schema}.currencies
                            WHERE is_enabled = TRUE
                            ORDER BY LOWER(code) ASC
                            LIMIT 1
                        )
                    `,
                    [],
                    client,
                );
            }
        }
    });
}

// A currency's code is what every table, ledger, PDF and export shows, so it can be renamed
// (e.g. TRY shown as "TL") and custom currencies pick their own. Letters/digits of any script plus
// $ . _ - only: no spaces, and none of the "|" / ">" the price calculator's per-user keys use as
// separators. Mirrored client-side in src/shared/utils/currencyCode.ts (same rule, localized message).
const CURRENCY_CODE_PATTERN = /^[\p{L}\p{N}$._-]{1,10}$/u;

function normalizeCurrencyCode(raw) {
    const code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    if (!CURRENCY_CODE_PATTERN.test(code)) {
        throw new Error('A currency code is 1-10 letters or digits, with no spaces.');
    }
    return code;
}

async function withCurrencyCodeConflictMessage(code, run) {
    try {
        return await run();
    } catch (error) {
        // Only `code` can collide here: catalog_code is never written by create/update.
        if (error?.code === '23505') {
            throw new Error(`Another currency already uses the code ${code}.`);
        }
        throw error;
    }
}

// A custom currency: one the built-in catalog doesn't have (catalog_code stays NULL, so its name
// is shown exactly as typed rather than localized). It goes straight into the used list, and
// becomes the main currency only if there is none yet — the same rule as enableCurrency.
async function createCurrency(app, currency) {
    const code = normalizeCurrencyCode(currency?.code);
    const name = typeof currency?.name === 'string' ? currency.name.trim() : '';
    if (!name) {
        throw new Error('Currency code and name are required.');
    }
    const symbol = typeof currency?.symbol === 'string' ? currency.symbol.trim() : '';

    const { schema } = await getSchemaInfo(app);
    const result = await withCurrencyCodeConflictMessage(code, () =>
        query(
            `
                INSERT INTO ${schema}.currencies (code, name, symbol, is_enabled, is_main)
                SELECT $1, $2, $3, TRUE, NOT EXISTS (SELECT 1 FROM ${schema}.currencies WHERE is_enabled = TRUE AND is_main = TRUE)
                RETURNING id
            `,
            [code, name, symbol],
        ),
    );
    return { id: result.rows[0].id };
}

// Partial update: only the fields present in the payload change. Every account, transaction and
// setting points at the currency by id, so a new code shows up everywhere on the next load; the
// row's catalog_code is untouched, so a renamed catalog currency keeps its localized name.
async function updateCurrency(app, currency) {
    if (!currency?.id) {
        throw new Error('Currency id is required.');
    }

    const sets = [];
    const params = [];
    let code = '';
    if (currency.code !== undefined) {
        code = normalizeCurrencyCode(currency.code);
        params.push(code);
        sets.push(`code = $${params.length}`);
    }
    if (currency.name !== undefined) {
        const name = typeof currency.name === 'string' ? currency.name.trim() : '';
        if (!name) {
            throw new Error('Currency code and name are required.');
        }
        params.push(name);
        sets.push(`name = $${params.length}`);
    }
    if (currency.symbol !== undefined) {
        params.push(typeof currency.symbol === 'string' ? currency.symbol.trim() : '');
        sets.push(`symbol = $${params.length}`);
    }
    if (!sets.length) {
        return;
    }

    const { schema } = await getSchemaInfo(app);
    params.push(currency.id);
    await withCurrencyCodeConflictMessage(code, () =>
        query(`UPDATE ${schema}.currencies SET ${sets.join(', ')} WHERE id = $${params.length}`, params),
    );
}

async function deleteCurrency(app, currencyId) {
    const { schema } = await getSchemaInfo(app);
    await query(`DELETE FROM ${schema}.currencies WHERE id = $1`, [currencyId]);
}

async function deleteAllCurrencies(app) {
    const { schema } = await getSchemaInfo(app);
    await query(`DELETE FROM ${schema}.currencies`);
}

async function reseedCurrencies(app) {
    const { schema } = await getSchemaInfo(app);
    await withTransaction((client) => seedCurrenciesForSchema(schema, client));
}

async function setMainCurrency(app, currencyId) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(
        `SELECT id, CASE WHEN is_enabled THEN 1 ELSE 0 END AS "isEnabled" FROM ${schema}.currencies WHERE id = $1`,
        [currencyId],
    );
    const currency = result.rows[0];

    if (!currency) {
        throw new Error('Currency not found.');
    }
    if (!currency.isEnabled) {
        throw new Error('Select this currency in the used currencies list before making it the main currency.');
    }

    await withTransaction(async (client) => {
        await query(`UPDATE ${schema}.currencies SET is_main = FALSE`, [], client);
        await query(`UPDATE ${schema}.currencies SET is_main = TRUE WHERE id = $1`, [currencyId], client);
    });
}

async function listTransactions(app) {
    const { schema } = await getSchemaInfo(app);
    const isMember = app?.role === 'member';
    // A `member` may only see a transaction touching Treasury/another cashbox when their OWN
    // cashbox is one of the two sides (their day-to-day client transactions plus their own
    // Treasury handovers). Anything else involving a system account (Treasury's direct
    // dealings, another member's cashbox) is invisible to them — owner/admin/viewer see every
    // transaction unfiltered, same as today.
    const memberFilter = isMember
        ? `AND (
                NOT (COALESCE(c_from.is_system, FALSE) OR COALESCE(c_to.is_system, FALSE))
                OR (c_from.system_kind = 'cashbox' AND c_from.owner_user_id = $1)
                OR (c_to.system_kind = 'cashbox' AND c_to.owner_user_id = $1)
            )`
        : '';
    const result = await query(
        `
            SELECT
                t.id,
                t.account_from_id AS "accountFromId",
                COALESCE(c_from.name, '') AS "clientFromName",
                COALESCE(acur_from.code, '') AS "accountFromCurrencyCode",
                COALESCE(acur_from.symbol, '') AS "accountFromCurrencySymbol",
                t.account_to_id AS "accountToId",
                COALESCE(c_to.name, '') AS "clientToName",
                COALESCE(acur_to.code, '') AS "accountToCurrencyCode",
                COALESCE(acur_to.symbol, '') AS "accountToCurrencySymbol",
                t.currency_id AS "currencyId",
                cur.code AS "currencyCode",
                cur.symbol AS "currencySymbol",
                t.amount,
                t.type,
                t.exchange_rate_from AS "exchangeRateFrom",
                t.commission_from AS "commissionFrom",
                t.exchange_rate_to AS "exchangeRateTo",
                t.commission_to AS "commissionTo",
                CASE WHEN t.exchange_rate_from_reversed THEN 1 ELSE 0 END AS "exchangeRateFromReversed",
                CASE WHEN t.exchange_rate_to_reversed THEN 1 ELSE 0 END AS "exchangeRateToReversed",
                t.charges,
                t.charges_currency_id AS "chargesCurrencyId",
                chcur.code AS "chargesCurrencyCode",
                chcur.symbol AS "chargesCurrencySymbol",
                t.charges_payer AS "chargesPayer",
                t.charges_exchange_rate AS "chargesExchangeRate",
                t.charges_description AS "chargesDescription",
                t.charges2,
                t.charges2_currency_id AS "charges2CurrencyId",
                chcur2.code AS "charges2CurrencyCode",
                chcur2.symbol AS "charges2CurrencySymbol",
                t.charges2_payer AS "chargesPayer2",
                t.charges2_exchange_rate AS "charges2ExchangeRate",
                t.charges2_description AS "charges2Description",
                t.description,
                COALESCE(t.description_from, '') AS "descriptionFrom",
                COALESCE(t.description_to, '') AS "descriptionTo",
                t.exchange_actual_amount AS "exchangeActualAmount",
                COALESCE(t.archive_note, '') AS "archiveNote",
                COALESCE(t.counter_party, '') AS "counterParty",
                CASE WHEN t.is_archived THEN 1 ELSE 0 END AS "isArchived",
                CASE WHEN t.archive_hidden THEN 1 ELSE 0 END AS "archiveHidden",
                t.distribution_location_id AS "distributionLocationId",
                dloc.name AS "distributionLocationName",
                dloc.kind AS "distributionLocationKind",
                t.ledger_pos_from AS "ledgerPosFrom",
                t.ledger_pos_to AS "ledgerPosTo",
                t.pdf_hidden_from AS "pdfHiddenFrom",
                t.pdf_hidden_to AS "pdfHiddenTo",
                t.created_at AS "createdAt"
            FROM ${schema}.transactions t
            LEFT JOIN ${schema}.client_accounts ca_from ON ca_from.id = t.account_from_id
            LEFT JOIN ${schema}.clients c_from ON c_from.id = ca_from.client_id
            LEFT JOIN ${schema}.currencies acur_from ON acur_from.id = ca_from.currency_id
            LEFT JOIN ${schema}.client_accounts ca_to ON ca_to.id = t.account_to_id
            LEFT JOIN ${schema}.clients c_to ON c_to.id = ca_to.client_id
            LEFT JOIN ${schema}.currencies acur_to ON acur_to.id = ca_to.currency_id
            JOIN ${schema}.currencies cur ON cur.id = t.currency_id
            LEFT JOIN ${schema}.currencies chcur ON chcur.id = t.charges_currency_id
            LEFT JOIN ${schema}.currencies chcur2 ON chcur2.id = t.charges2_currency_id
            LEFT JOIN ${schema}.distribution_locations dloc ON dloc.id = t.distribution_location_id
            WHERE t.deleted_at IS NULL
            ${memberFilter}
            ORDER BY t.created_at DESC
        `,
        isMember ? [app.userId] : [],
    );
    return result.rows;
}

// Looks up is_system/system_kind/owner_user_id for a set of client_accounts ids in one
// round-trip. Used by the write-time Treasury/Cashbox ownership guards below.
async function resolveSystemAccountInfo(app, accountIds) {
    const ids = [...new Set(accountIds.filter((id) => id != null).map(Number))];
    if (!ids.length) return new Map();
    const { schema } = await getSchemaInfo(app);
    const result = await query(
        `
            SELECT ca.id AS "accountId", c.is_system AS "isSystem", c.system_kind AS "systemKind", c.owner_user_id AS "ownerUserId"
            FROM ${schema}.client_accounts ca
            JOIN ${schema}.clients c ON c.id = ca.client_id
            WHERE ca.id = ANY($1::bigint[])
        `,
        [ids],
    );
    return new Map(result.rows.map((row) => [Number(row.accountId), row]));
}

// Rejects a write that would attach something to a client/account sitting in the Trash (or
// gone entirely). Before soft delete the foreign key caught this; now the row still exists, so
// a stale page posting to an account someone else just deleted would otherwise land an entry
// on an invisible ledger. Checks the owning client too — an account is only as live as its
// client (deleteClient trashes both, but belt and braces).
async function assertAccountsLive(schema, accountIds, executor) {
    const ids = [...new Set(accountIds.map(Number).filter((id) => Number.isFinite(id) && id > 0))];
    if (!ids.length) return;
    const result = await query(
        `SELECT ca.id
         FROM ${schema}.client_accounts ca
         JOIN ${schema}.clients c ON c.id = ca.client_id
         WHERE ca.id = ANY($1::bigint[]) AND ca.deleted_at IS NULL AND c.deleted_at IS NULL`,
        [ids],
        executor,
    );
    if (result.rows.length !== ids.length) {
        throw new Error('This account was deleted (it may be in the Trash). Refresh the page and try again.');
    }
}

async function assertTransactionLive(schema, transactionId, executor) {
    const result = await query(`SELECT 1 FROM ${schema}.transactions WHERE id = $1 AND deleted_at IS NULL`, [Number(transactionId)], executor);
    if (!result.rows.length) {
        throw new Error('This transaction no longer exists (it may be in the Trash). Refresh the page and try again.');
    }
}

async function assertClientLive(schema, clientId, executor) {
    const result = await query(`SELECT 1 FROM ${schema}.clients WHERE id = $1 AND deleted_at IS NULL`, [Number(clientId)], executor);
    if (!result.rows.length) {
        throw new Error('This client was deleted (it may be in the Trash). Refresh the page and try again.');
    }
}

// Blocks a `member`-role user from posting a single-sided entry (reconciliation) directly
// against Treasury or another member's cashbox. owner/admin bypass (already have full access
// to every account); viewer never reaches a write path (blocked earlier by the binary
// writeActions gate in route.ts). A member's own cashbox is always allowed.
async function assertMemberCanWriteAccount(app, accountId) {
    if (app?.role !== 'member' || accountId == null) return;
    const infoById = await resolveSystemAccountInfo(app, [accountId]);
    const info = infoById.get(Number(accountId));
    if (!info?.isSystem) return;
    const isOwnCashbox = info.systemKind === 'cashbox' && info.ownerUserId === app.userId;
    if (!isOwnCashbox) {
        throw new Error('You do not have permission to modify this Treasury/Cashbox entry.');
    }
}

// Client-level twin of assertMemberCanWriteAccount, for the write paths that are handed a
// client id rather than an account id (createClientAccount). Same rule, same reasoning: a
// `member` may not attach anything to a system client other than their own cashbox. Kept as a
// separate query rather than routed through resolveSystemAccountInfo because that one keys off
// client_accounts, and the account being guarded here does not exist yet.
async function assertMemberCanWriteClient(app, clientId) {
    if (app?.role !== 'member' || clientId == null) return;
    const { schema } = await getSchemaInfo(app);
    const result = await query(
        `SELECT is_system AS "isSystem", system_kind AS "systemKind", owner_user_id AS "ownerUserId" FROM ${schema}.clients WHERE id = $1`,
        [Number(clientId)],
    );
    const info = result.rows[0];
    if (!info?.isSystem) return;
    const isOwnCashbox = info.systemKind === 'cashbox' && info.ownerUserId === app.userId;
    if (!isOwnCashbox) {
        throw new Error('You do not have permission to modify this Treasury/Cashbox entry.');
    }
}

// Blocks a `member`-role user from writing a two-sided transaction that touches Treasury
// directly or another member's cashbox. owner/admin bypass; viewer never reaches here. A
// legitimate cashbox<->Treasury handover is allowed: Treasury on one side is fine as long as
// the OTHER side is the requesting member's own cashbox. This is the real enforcement point —
// the read-side filtering in listTransactions/listAllClientAccounts alone would still let a
// crafted POST write into Treasury or someone else's cashbox.
async function assertMemberCanWriteTransaction(app, { accountFromId, accountToId }) {
    if (app?.role !== 'member') return;
    const infoById = await resolveSystemAccountInfo(app, [accountFromId, accountToId]);
    const fromInfo = accountFromId != null ? infoById.get(Number(accountFromId)) : null;
    const toInfo = accountToId != null ? infoById.get(Number(accountToId)) : null;

    const isOwnCashbox = (info) => Boolean(info?.isSystem) && info.systemKind === 'cashbox' && info.ownerUserId === app.userId;
    const isTreasury = (info) => Boolean(info?.isSystem) && info.systemKind === 'treasury';
    const isOwnHandoverPair = (isOwnCashbox(fromInfo) && isTreasury(toInfo)) || (isTreasury(fromInfo) && isOwnCashbox(toInfo));

    const sideAllowed = (info) => {
        if (!info?.isSystem) return true;
        if (isOwnCashbox(info)) return true;
        if (isTreasury(info)) return isOwnHandoverPair;
        return false; // another member's cashbox
    };

    if (!sideAllowed(fromInfo) || !sideAllowed(toInfo)) {
        throw new Error('You do not have permission to modify this Treasury/Cashbox entry.');
    }
}

async function createTransaction(app, txn) {
    const isArchived = Boolean(txn.isArchived);
    // Archive-only records (pre-DB history) may have no party at all; normal transactions need at least one.
    if (!isArchived && !txn.accountFromId && !txn.accountToId) {
        throw new Error('At least one party (sender or receiver) is required.');
    }
    if (!txn.currencyId) {
        throw new Error('Amount currency is required.');
    }
    await assertMemberCanWriteTransaction(app, { accountFromId: txn.accountFromId, accountToId: txn.accountToId });

    const { schema } = await getSchemaInfo(app);
    await assertAccountsLive(schema, [txn.accountFromId, txn.accountToId]);
    const hasCustomCreatedAt = typeof txn.createdAt === 'string' && txn.createdAt.trim().length > 0;

    // Archive-only records are deliberately backdated historical entries (see the isArchived
    // comment above) and never touch client balances, so they're exempt from the lock — only
    // real, balance-affecting transactions are guarded.
    if (!isArchived && hasCustomCreatedAt) {
        await assertPastEditAllowed(app, app.todayKey, txn.createdAt.trim());
    }
    await assertReconciliationNotViolated(
        app,
        [
            {
                accountFromId: txn.accountFromId,
                accountToId: txn.accountToId,
                createdAt: hasCustomCreatedAt ? txn.createdAt.trim() : new Date().toISOString(),
                refId: RECONCILIATION_NEW_ROW_REF_ID,
                isArchived,
            },
        ],
        Boolean(txn.acknowledgeReconciliationOverride),
    );

    if (hasCustomCreatedAt) {
        const result = await query(
            `
                INSERT INTO ${schema}.transactions (
                    account_from_id,
                    account_to_id,
                    currency_id,
                    amount,
                    type,
                    exchange_rate_from,
                    commission_from,
                    exchange_rate_to,
                    commission_to,
                    exchange_rate_from_reversed,
                    exchange_rate_to_reversed,
                    charges,
                    charges_currency_id,
                    charges_payer,
                    charges_exchange_rate,
                    charges_description,
                    description,
                    description_from,
                    description_to,
                    exchange_actual_amount,
                    is_archived,
                    archive_note,
                    counter_party,
                    distribution_location_id,
                    created_at,
                    charges2,
                    charges2_currency_id,
                    charges2_payer,
                    charges2_exchange_rate,
                    charges2_description,
                    created_by
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31)
                RETURNING id
            `,
            [
                txn.accountFromId || null,
                txn.accountToId || null,
                txn.currencyId,
                txn.amount || 0,
                txn.type || 'exchange',
                txn.exchangeRateFrom != null ? txn.exchangeRateFrom : 1,
                txn.commissionFrom || 0,
                txn.exchangeRateTo != null ? txn.exchangeRateTo : 1,
                txn.commissionTo || 0,
                Boolean(txn.exchangeRateFromReversed),
                Boolean(txn.exchangeRateToReversed),
                txn.charges || 0,
                txn.chargesCurrencyId || null,
                txn.chargesPayer || '',
                txn.chargesExchangeRate != null ? txn.chargesExchangeRate : 1,
                txn.chargesDescription?.trim() || '',
                txn.description?.trim() || '',
                txn.descriptionFrom?.trim() || '',
                txn.descriptionTo?.trim() || '',
                txn.exchangeActualAmount != null ? txn.exchangeActualAmount : null,
                isArchived,
                txn.archiveNote?.trim() || '',
                txn.counterParty?.trim() || '',
                txn.distributionLocationId || null,
                txn.createdAt.trim(),
                txn.charges2 || 0,
                txn.charges2CurrencyId || null,
                txn.chargesPayer2 || '',
                txn.charges2ExchangeRate != null ? txn.charges2ExchangeRate : 1,
                txn.charges2Description?.trim() || '',
                app?.userId || null,
            ],
        );
        return { id: result.rows[0].id };
    }

    const result = await query(
        `
            INSERT INTO ${schema}.transactions (
                account_from_id,
                account_to_id,
                currency_id,
                amount,
                type,
                exchange_rate_from,
                commission_from,
                exchange_rate_to,
                commission_to,
                exchange_rate_from_reversed,
                exchange_rate_to_reversed,
                charges,
                charges_currency_id,
                charges_payer,
                charges_exchange_rate,
                charges_description,
                description,
                description_from,
                description_to,
                exchange_actual_amount,
                is_archived,
                archive_note,
                counter_party,
                distribution_location_id,
                charges2,
                charges2_currency_id,
                charges2_payer,
                charges2_exchange_rate,
                charges2_description,
                created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30)
            RETURNING id
        `,
        [
            txn.accountFromId || null,
            txn.accountToId || null,
            txn.currencyId,
            txn.amount || 0,
            txn.type || 'exchange',
            txn.exchangeRateFrom != null ? txn.exchangeRateFrom : 1,
            txn.commissionFrom || 0,
            txn.exchangeRateTo != null ? txn.exchangeRateTo : 1,
            txn.commissionTo || 0,
            Boolean(txn.exchangeRateFromReversed),
            Boolean(txn.exchangeRateToReversed),
            txn.charges || 0,
            txn.chargesCurrencyId || null,
            txn.chargesPayer || '',
            txn.chargesExchangeRate != null ? txn.chargesExchangeRate : 1,
            txn.chargesDescription?.trim() || '',
            txn.description?.trim() || '',
            txn.descriptionFrom?.trim() || '',
            txn.descriptionTo?.trim() || '',
            txn.exchangeActualAmount != null ? txn.exchangeActualAmount : null,
            isArchived,
            txn.archiveNote?.trim() || '',
            txn.counterParty?.trim() || '',
            txn.distributionLocationId || null,
            txn.charges2 || 0,
            txn.charges2CurrencyId || null,
            txn.chargesPayer2 || '',
            txn.charges2ExchangeRate != null ? txn.charges2ExchangeRate : 1,
            txn.charges2Description?.trim() || '',
            app?.userId || null,
        ],
    );
    return { id: result.rows[0].id };
}

// Snapshots a transaction as it exists RIGHT NOW into transaction_history, before the caller
// overwrites, trashes or restores it. `action` is 'update', 'delete' or 'restore'.
//
// Callers must pass an `executor` (a client inside withTransaction) so the snapshot and the
// change it describes commit or roll back together — a snapshot without its change would
// invent an edit that never happened, and a change without its snapshot loses the audit record.
//
// Deliberately NOT covered by this, because none of them go through a single-row path:
//   * deleteAllTransactions      — trashes the table wholesale (and its restore)
//   * deleteClient/deleteClientAccount — trash every transaction on the account(s) (and restores)
//   * ON DELETE CASCADE          — rows removed when a currency is deleted or the Trash is purged
//   * moveAccountTransactions    — bulk re-pointing of account_from_id/account_to_id
// If per-row history is ever wanted for those, they need their own snapshot loop; today they
// leave no trail, and that limitation is intentional rather than overlooked.
async function recordTransactionHistory(app, schema, transactionId, action, executor) {
    const existing = await query(`SELECT * FROM ${schema}.transactions WHERE id = $1`, [transactionId], executor);
    const row = existing.rows[0];
    if (!row) {
        return;
    }

    await query(
        `INSERT INTO ${schema}.transaction_history (transaction_id, action, changed_by, snapshot) VALUES ($1, $2, $3, $4)`,
        [transactionId, action, app?.userId || null, JSON.stringify(row)],
        executor,
    );
}

async function updateTransaction(app, txn) {
    if (!txn.id) {
        throw new Error('Transaction id is required.');
    }
    if (!txn.accountFromId && !txn.accountToId) {
        throw new Error('At least one party (sender or receiver) is required.');
    }
    if (!txn.currencyId) {
        throw new Error('Amount currency is required.');
    }
    await assertMemberCanWriteTransaction(app, { accountFromId: txn.accountFromId, accountToId: txn.accountToId });

    const { schema } = await getSchemaInfo(app);

    const existing = await query(
        // Everything isSameDayRetime compares comes along here, so a pure reorder can be told
        // apart from an edit without a second round-trip.
        `SELECT created_at AS "createdAt", is_archived AS "isArchived", account_from_id AS "accountFromId", account_to_id AS "accountToId",
                currency_id AS "currencyId", amount, type,
                exchange_rate_from AS "exchangeRateFrom", commission_from AS "commissionFrom",
                exchange_rate_to AS "exchangeRateTo", commission_to AS "commissionTo",
                exchange_rate_from_reversed AS "exchangeRateFromReversed", exchange_rate_to_reversed AS "exchangeRateToReversed",
                charges, charges_currency_id AS "chargesCurrencyId", charges_payer AS "chargesPayer", charges_exchange_rate AS "chargesExchangeRate",
                charges2, charges2_currency_id AS "charges2CurrencyId", charges2_payer AS "chargesPayer2", charges2_exchange_rate AS "charges2ExchangeRate",
                exchange_actual_amount AS "exchangeActualAmount"
         FROM ${schema}.transactions WHERE id = $1 AND deleted_at IS NULL`,
        [txn.id],
    );
    const existingRow = existing.rows[0];
    // Used to fall through and UPDATE zero rows silently. With soft delete the likely cause is
    // an edit from a stale page after someone else moved the row to the Trash — say so.
    if (!existingRow) {
        throw new Error('This transaction no longer exists (it may be in the Trash). Refresh the page and try again.');
    }
    await assertAccountsLive(schema, [txn.accountFromId, txn.accountToId]);
    if (existingRow && !existingRow.isArchived) {
        await assertPastEditAllowed(app, app.todayKey, existingRow.createdAt, txn.createdAt);
    }
    if (existingRow) {
        await assertReconciliationNotViolated(
            app,
            [
                { accountFromId: existingRow.accountFromId, accountToId: existingRow.accountToId, createdAt: existingRow.createdAt, refId: txn.id, isArchived: existingRow.isArchived },
                { accountFromId: txn.accountFromId, accountToId: txn.accountToId, createdAt: txn.createdAt, refId: txn.id, isArchived: existingRow.isArchived },
            ],
            // A same-day reorder is exempt on its own merits (see isSameDayRetime) — it is the
            // one write the client's precise guard correctly stays silent about, so requiring an
            // override for it only ever produced a drag that snapped back.
            Boolean(txn.acknowledgeReconciliationOverride) || isSameDayRetime(existingRow, txn),
        );
    }

    // A position orders a row within ITS day (ledger_pos_from/to); on another day it means
    // nothing, so a re-dated row goes back to following its created_at in both ledgers.
    const dateChanged = createdAtDateKey(existingRow.createdAt) !== createdAtDateKey(txn.createdAt);

    await withTransaction(async (client) => {
        await recordTransactionHistory(app, schema, txn.id, 'update', client);
        await query(
            `
                UPDATE ${schema}.transactions
                SET account_from_id = $1,
                    account_to_id = $2,
                    currency_id = $3,
                    amount = $4,
                    type = $5,
                    exchange_rate_from = $6,
                    commission_from = $7,
                    exchange_rate_to = $8,
                    commission_to = $9,
                    exchange_rate_from_reversed = $10,
                    exchange_rate_to_reversed = $11,
                    charges = $12,
                    charges_currency_id = $13,
                    charges_payer = $14,
                    charges_exchange_rate = $15,
                    charges_description = $16,
                    description = $17,
                    archive_note = COALESCE($18, archive_note),
                    created_at = $19,
                    -- Per-side overrides are preserved (COALESCE) when a caller omits them, so the
                    -- table inline-edit / reorder paths don't wipe descriptions set at creation time.
                    description_from = COALESCE($21, description_from),
                    description_to = COALESCE($22, description_to),
                    -- Exchange actual-amount override is preserved (COALESCE) when a caller omits it, so
                    -- table inline-edit / reorder paths don't wipe an override set at creation time.
                    exchange_actual_amount = COALESCE($23, exchange_actual_amount),
                    distribution_location_id = $24,
                    -- Only the one-sided-transaction path sends counterParty; other paths leave it
                    -- untouched via COALESCE (same precedent as archiveNote above).
                    counter_party = COALESCE($25, counter_party),
                    charges2 = $26,
                    charges2_currency_id = $27,
                    charges2_payer = $28,
                    charges2_exchange_rate = $29,
                    charges2_description = $30,
                    -- Audit stamp: who last touched this row, and when. The values being replaced
                    -- are captured in transaction_history by recordTransactionHistory above.
                    updated_by = $31,
                    updated_at = NOW(),
                    ledger_pos_from = CASE WHEN $32 THEN NULL ELSE ledger_pos_from END,
                    ledger_pos_to = CASE WHEN $32 THEN NULL ELSE ledger_pos_to END
                WHERE id = $20 AND deleted_at IS NULL
            `,
            [
                txn.accountFromId || null,
                txn.accountToId || null,
                txn.currencyId,
                txn.amount || 0,
                txn.type || 'exchange',
                txn.exchangeRateFrom != null ? txn.exchangeRateFrom : 1,
                txn.commissionFrom || 0,
                txn.exchangeRateTo != null ? txn.exchangeRateTo : 1,
                txn.commissionTo || 0,
                Boolean(txn.exchangeRateFromReversed),
                Boolean(txn.exchangeRateToReversed),
                txn.charges || 0,
                txn.chargesCurrencyId || null,
                txn.chargesPayer || '',
                txn.chargesExchangeRate != null ? txn.chargesExchangeRate : 1,
                txn.chargesDescription?.trim() || '',
                txn.description?.trim() || '',
                // Only the table inline-edit sends archiveNote; other paths leave it untouched via COALESCE.
                txn.archiveNote === undefined || txn.archiveNote === null ? null : String(txn.archiveNote).trim(),
                txn.createdAt,
                txn.id,
                txn.descriptionFrom === undefined || txn.descriptionFrom === null ? null : String(txn.descriptionFrom).trim(),
                txn.descriptionTo === undefined || txn.descriptionTo === null ? null : String(txn.descriptionTo).trim(),
                txn.exchangeActualAmount === undefined ? null : txn.exchangeActualAmount,
                txn.distributionLocationId || null,
                txn.counterParty === undefined || txn.counterParty === null ? null : String(txn.counterParty).trim(),
                txn.charges2 || 0,
                txn.charges2CurrencyId || null,
                txn.chargesPayer2 || '',
                txn.charges2ExchangeRate != null ? txn.charges2ExchangeRate : 1,
                txn.charges2Description?.trim() || '',
                app?.userId || null,
                dateChanged,
            ],
            client,
        );
    });
}

// Re-orders rows WITHIN their day in one client's ledger: writes only the side of each
// transaction that belongs to `accountId`, leaving the counterparty's order alone (see
// ledger_pos_from/to in postgres.js and ledgerOrder.ts). This is what a same-day drag and the
// row's Move menu send; a drag onto ANOTHER day changes the date through updateTransaction.
//
// Deliberately light: no transaction_history entry (it changes no fact about the transaction,
// only where one ledger draws it) and no reconciliation backstop — membership of a ✓ is frozen by
// calendar day and id set (isReconciledMemberServer), neither of which this touches; the client
// re-points any ✓ a reorder crosses through updateReconciliation, as before. It does answer to the
// past-edit lock, as every reorder always has, and to the member write rules.
async function setLedgerPositions(app, { accountId, positions } = {}) {
    const account = Number(accountId);
    const entries = (Array.isArray(positions) ? positions : [])
        .map((entry) => ({ id: Number(entry?.id), position: Number(entry?.position) }))
        .filter((entry) => Number.isFinite(entry.id) && Number.isFinite(entry.position));
    if (!account || !entries.length) {
        return { ok: true, updated: 0 };
    }

    const { schema } = await getSchemaInfo(app);
    const ids = entries.map((entry) => entry.id);
    const existing = await query(
        `SELECT id, created_at AS "createdAt", is_archived AS "isArchived", account_from_id AS "accountFromId", account_to_id AS "accountToId"
         FROM ${schema}.transactions WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL`,
        [ids],
    );
    if (existing.rows.length !== new Set(ids).size) {
        throw new Error('This transaction no longer exists (it may be in the Trash). Refresh the page and try again.');
    }
    for (const row of existing.rows) {
        if (row.accountFromId !== account && row.accountToId !== account) {
            throw new Error('A transaction in this reorder does not belong to this ledger. Refresh the page and try again.');
        }
        await assertMemberCanWriteTransaction(app, row);
    }
    const dated = existing.rows.filter((row) => !row.isArchived).map((row) => row.createdAt);
    if (dated.length) {
        await assertPastEditAllowed(app, app.todayKey, ...dated);
    }

    const result = await query(
        `UPDATE ${schema}.transactions t
         SET ledger_pos_from = CASE WHEN t.account_from_id = $1 THEN p.position ELSE t.ledger_pos_from END,
             ledger_pos_to = CASE WHEN t.account_to_id = $1 THEN p.position ELSE t.ledger_pos_to END
         FROM unnest($2::bigint[], $3::double precision[]) AS p(id, position)
         WHERE t.id = p.id AND t.deleted_at IS NULL`,
        [account, ids, entries.map((entry) => entry.position)],
    );
    return { ok: true, updated: result.rowCount || 0 };
}

// A pure display-filter toggle (Archive table row hidden/unhidden) — deliberately a small,
// standalone action rather than going through updateTransaction: it never touches
// balance-affecting fields, so it shouldn't require the full payload or trip the
// past-edit-lock check the way a real edit does.
async function setTransactionArchiveHidden(app, { id, hidden }) {
    if (!id) {
        throw new Error('Transaction id is required.');
    }
    const { schema } = await getSchemaInfo(app);
    const existing = await query(`SELECT account_from_id AS "accountFromId", account_to_id AS "accountToId" FROM ${schema}.transactions WHERE id = $1 AND deleted_at IS NULL`, [id]);
    const existingRow = existing.rows[0];
    if (!existingRow) {
        throw new Error('Transaction not found.');
    }
    await assertMemberCanWriteTransaction(app, { accountFromId: existingRow.accountFromId, accountToId: existingRow.accountToId });
    await query(`UPDATE ${schema}.transactions SET archive_hidden = $1 WHERE id = $2 AND deleted_at IS NULL`, [Boolean(hidden), id]);
}

// Marks one side of a transaction as hidden (or not) from that side's exported ledger
// statement. A display flag like archive_hidden: it never touches balance-affecting fields, so
// it skips updateTransaction and the past-edit lock. Owner-only, enforced in route.ts.
async function setTransactionPdfHidden(app, { id, accountId, hidden }) {
    if (!id || !accountId) {
        throw new Error('Transaction id and account id are required.');
    }
    const { schema } = await getSchemaInfo(app);
    const existing = await query(`SELECT account_from_id AS "accountFromId", account_to_id AS "accountToId" FROM ${schema}.transactions WHERE id = $1 AND deleted_at IS NULL`, [id]);
    const existingRow = existing.rows[0];
    if (!existingRow) {
        throw new Error('Transaction not found.');
    }
    const column = Number(existingRow.accountFromId) === Number(accountId) ? 'pdf_hidden_from' : Number(existingRow.accountToId) === Number(accountId) ? 'pdf_hidden_to' : null;
    if (!column) {
        throw new Error("This transaction is not in that account's ledger.");
    }
    await query(`UPDATE ${schema}.transactions SET ${column} = $1 WHERE id = $2 AND deleted_at IS NULL`, [Boolean(hidden), id]);
}

async function deleteTransaction(app, payload) {
    // Accepts either the raw transaction id (legacy shape) or { id, acknowledgeReconciliationOverride }.
    const transactionId = typeof payload === 'object' && payload !== null ? payload.id : payload;
    const acknowledgeReconciliationOverride = typeof payload === 'object' && payload !== null ? payload.acknowledgeReconciliationOverride : false;
    const { schema } = await getSchemaInfo(app);
    const existing = await query(
        `SELECT created_at AS "createdAt", is_archived AS "isArchived", account_from_id AS "accountFromId", account_to_id AS "accountToId" FROM ${schema}.transactions WHERE id = $1 AND deleted_at IS NULL`,
        [transactionId],
    );
    const existingRow = existing.rows[0];
    // Already in the Trash (or gone): nothing to do, same as the old DELETE of a missing id.
    if (!existingRow) {
        return { ok: true, batchId: null, count: 0 };
    }
    await assertMemberCanWriteTransaction(app, { accountFromId: existingRow.accountFromId, accountToId: existingRow.accountToId });
    if (!existingRow.isArchived) {
        await assertPastEditAllowed(app, app.todayKey, existingRow.createdAt);
    }
    await assertReconciliationNotViolated(
        app,
        [{ accountFromId: existingRow.accountFromId, accountToId: existingRow.accountToId, createdAt: existingRow.createdAt, refId: transactionId, isArchived: existingRow.isArchived }],
        Boolean(acknowledgeReconciliationOverride),
    );
    return withTransaction(async (client) => {
        // Snapshot and move to the Trash together, so the 'delete' history entry and the
        // delete it describes commit or roll back as one. After the 30-day purge that snapshot
        // is the only surviving copy of the transaction.
        await recordTransactionHistory(app, schema, transactionId, 'delete', client);
        const batchId = await createTrashBatch(schema, { kind: 'transaction', label: '', userId: app?.userId }, client);
        await query(
            `UPDATE ${schema}.transactions SET ${TRASH_STAMP} WHERE id = $3 AND deleted_at IS NULL`,
            [app?.userId || null, batchId, transactionId],
            client,
        );
        return { ok: true, batchId, count: 1 };
    });
}

// The audit trail for one transaction: who created it, plus every recorded change, newest
// first. Returns raw user ids in `changedBy`/`createdBy` — the route resolves those to display
// names, since users live in the shared `public` schema, outside this workspace schema.
async function listTransactionHistory(app, payload) {
    const transactionId = typeof payload === 'object' && payload !== null ? payload.transactionId : payload;
    if (!transactionId) {
        throw new Error('Transaction id is required.');
    }

    const { schema } = await getSchemaInfo(app);

    // The transaction itself may be gone (a 'delete' history row outlives it), so this is a
    // separate lookup that's allowed to come back empty rather than a join.
    const current = await query(
        `SELECT created_by AS "createdBy", updated_by AS "updatedBy", created_at AS "createdAt", updated_at AS "updatedAt",
                deleted_by AS "deletedBy", deleted_at AS "deletedAt"
         FROM ${schema}.transactions WHERE id = $1`,
        [transactionId],
    );

    const history = await query(
        `SELECT id, action, changed_by AS "changedBy", changed_at AS "changedAt", snapshot
         FROM ${schema}.transaction_history
         WHERE transaction_id = $1
         ORDER BY changed_at DESC, id DESC`,
        [transactionId],
    );

    return { current: current.rows[0] || null, history: history.rows };
}

// Danger Zone wipe — every transaction (archived ones included, as before) moves to the Trash
// as ONE batch, so a misclick is a single Restore away for 30 days. Deliberately NOT snapshotted
// into transaction_history (see recordTransactionHistory): one history row per transaction
// would double the table on an operation whose entire point is to clear it out.
async function deleteAllTransactions(app) {
    const { schema } = await getSchemaInfo(app);
    return withTransaction(async (executor) => {
        const batchId = await createTrashBatch(schema, { kind: 'all_transactions', label: '', userId: app?.userId }, executor);
        const result = await query(
            `UPDATE ${schema}.transactions SET ${TRASH_STAMP} WHERE deleted_at IS NULL`,
            [app?.userId || null, batchId],
            executor,
        );
        if (!result.rowCount) {
            await query(`DELETE FROM ${schema}.trash_batches WHERE id = $1`, [batchId], executor);
            return { ok: true, batchId: null, count: 0 };
        }
        return { ok: true, batchId, count: result.rowCount };
    });
}

const TRASH_CLEAR = 'deleted_at = NULL, deleted_by = NULL, delete_batch_id = NULL';

// Drops trash_batches rows that no longer hold anything (fully restored or fully purged).
// `batchIds` null means check every batch — only the expiry sweep does that.
async function deleteEmptyTrashBatches(schema, batchIds, executor) {
    if (batchIds && !batchIds.length) return;
    await query(
        `DELETE FROM ${schema}.trash_batches b
         WHERE ${batchIds ? 'b.id = ANY($1::bigint[]) AND' : ''}
             NOT EXISTS (SELECT 1 FROM ${schema}.transactions x WHERE x.delete_batch_id = b.id AND x.deleted_at IS NOT NULL)
             AND NOT EXISTS (SELECT 1 FROM ${schema}.client_accounts x WHERE x.delete_batch_id = b.id AND x.deleted_at IS NOT NULL)
             AND NOT EXISTS (SELECT 1 FROM ${schema}.clients x WHERE x.delete_batch_id = b.id AND x.deleted_at IS NOT NULL)`,
        batchIds ? [batchIds] : [],
        executor,
    );
}

// Brings a Trash batch — or specific trashed transactions — back exactly as it was: same ids,
// so the row's history, reconciliation membership and ignored anomalies all re-attach, which the
// old "undo = re-create the transaction" never managed.
//
// Permissions: owner/admin may restore anything. A member may restore only single/bulk
// transaction deletes they made themselves (route.ts lets members call this; the check lives
// here because it depends on the rows). Restoring a transaction re-adds it to the balances it
// was removed from, so transaction restores answer to the same past-edit lock and
// reconciliation backstop the delete did. Client/account restores are owner/admin only and,
// like the client/account delete itself, run neither (the UI warns instead).
//
// Anything that can't come back without breaking an invariant — a row whose counterparty is in
// the Trash under another delete, or an account whose (client, currency) was re-created since —
// stays in the Trash and is reported in `blocked` (see trashPlanner.js).
async function restoreTrash(app, payload) {
    const { schema } = await getSchemaInfo(app);
    const isManager = app?.role === 'owner' || app?.role === 'admin';
    const batchId = payload?.batchId != null ? Number(payload.batchId) : null;
    const requestedIds = Array.isArray(payload?.transactionIds)
        ? [...new Set(payload.transactionIds.map(Number).filter((id) => Number.isFinite(id)))]
        : [];
    const override = Boolean(payload?.acknowledgeReconciliationOverride);
    if (!batchId && !requestedIds.length) {
        throw new Error('Nothing to restore was selected.');
    }

    return withTransaction(async (executor) => {
        let batch = null;
        let clients = [];
        let accounts = [];
        const transactionColumns = `t.id, t.account_from_id AS "accountFromId", t.account_to_id AS "accountToId", t.created_at AS "createdAt",
            t.is_archived AS "isArchived", t.deleted_by AS "deletedBy", t.delete_batch_id AS "batchId", b.kind AS "batchKind"`;
        let transactions;
        if (batchId) {
            batch = (await query(`SELECT id, kind, deleted_by AS "deletedBy" FROM ${schema}.trash_batches WHERE id = $1 FOR UPDATE`, [batchId], executor)).rows[0];
            if (!batch) {
                throw new Error('This item is no longer in the Trash.');
            }
            clients = (await query(`SELECT id FROM ${schema}.clients WHERE delete_batch_id = $1 AND deleted_at IS NOT NULL FOR UPDATE`, [batchId], executor)).rows;
            accounts = (
                await query(
                    `SELECT id, client_id AS "clientId", currency_id AS "currencyId" FROM ${schema}.client_accounts WHERE delete_batch_id = $1 AND deleted_at IS NOT NULL FOR UPDATE`,
                    [batchId],
                    executor,
                )
            ).rows;
            transactions = (
                await query(
                    `SELECT ${transactionColumns} FROM ${schema}.transactions t LEFT JOIN ${schema}.trash_batches b ON b.id = t.delete_batch_id
                     WHERE t.delete_batch_id = $1 AND t.deleted_at IS NOT NULL FOR UPDATE OF t`,
                    [batchId],
                    executor,
                )
            ).rows;
        } else {
            transactions = (
                await query(
                    `SELECT ${transactionColumns} FROM ${schema}.transactions t LEFT JOIN ${schema}.trash_batches b ON b.id = t.delete_batch_id
                     WHERE t.id = ANY($1::bigint[]) AND t.deleted_at IS NOT NULL FOR UPDATE OF t`,
                    [requestedIds],
                    executor,
                )
            ).rows;
        }

        if (!isManager) {
            const ownsAll = batch
                ? TRASH_TRANSACTION_KINDS.includes(batch.kind) && batch.deletedBy === app?.userId
                : transactions.every((row) => TRASH_TRANSACTION_KINDS.includes(row.batchKind) && row.deletedBy === app?.userId);
            if (!ownsAll) {
                throw new Error('You can only restore transactions you deleted yourself. Ask an admin or the workspace owner to restore this.');
            }
            for (const row of transactions) {
                await assertMemberCanWriteTransaction(app, row);
            }
        }

        // Current state of everything the candidates depend on, for the planner.
        const referencedAccountIds = [
            ...new Set(
                [...transactions.flatMap((row) => [row.accountFromId, row.accountToId]), ...accounts.map((row) => row.id)]
                    .filter((id) => id != null)
                    .map(Number),
            ),
        ];
        const accountInfo = new Map();
        if (referencedAccountIds.length) {
            const { rows } = await query(
                `SELECT ca.id, ca.client_id AS "clientId", c.name AS "clientName", (ca.deleted_at IS NULL AND c.deleted_at IS NULL) AS live
                 FROM ${schema}.client_accounts ca
                 JOIN ${schema}.clients c ON c.id = ca.client_id
                 WHERE ca.id = ANY($1::bigint[])`,
                [referencedAccountIds],
                executor,
            );
            for (const row of rows) {
                accountInfo.set(Number(row.id), { clientId: Number(row.clientId), clientName: row.clientName, live: Boolean(row.live) });
            }
        }
        const accountClientIds = [...new Set(accounts.map((row) => Number(row.clientId)))];
        const liveClientIds = new Set();
        const clientNames = new Map();
        const liveAccountKeys = new Set();
        if (accountClientIds.length) {
            const clientRows = (
                await query(`SELECT id, name, deleted_at IS NULL AS live FROM ${schema}.clients WHERE id = ANY($1::bigint[])`, [accountClientIds], executor)
            ).rows;
            for (const row of clientRows) {
                clientNames.set(Number(row.id), row.name);
                if (row.live) liveClientIds.add(Number(row.id));
            }
            const liveAccounts = (
                await query(
                    `SELECT client_id AS "clientId", currency_id AS "currencyId" FROM ${schema}.client_accounts WHERE client_id = ANY($1::bigint[]) AND deleted_at IS NULL`,
                    [accountClientIds],
                    executor,
                )
            ).rows;
            for (const row of liveAccounts) {
                liveAccountKeys.add(`${Number(row.clientId)}:${Number(row.currencyId)}`);
            }
        }

        const plan = planRestore({ clients, accounts, transactions, accountInfo, liveClientIds, liveAccountKeys, clientNames });
        const restoreTransactionIdSet = new Set(plan.restoreTransactionIds);
        const restoredTransactions = transactions.filter((row) => restoreTransactionIdSet.has(Number(row.id)));

        const isTransactionRestore = !batch || TRASH_TRANSACTION_KINDS.includes(batch.kind);
        if (isTransactionRestore && restoredTransactions.length) {
            const datedRows = restoredTransactions.filter((row) => !row.isArchived).map((row) => row.createdAt);
            if (datedRows.length) {
                await assertPastEditAllowed(app, app.todayKey, ...datedRows);
            }
            await assertReconciliationNotViolated(
                app,
                restoredTransactions.map((row) => ({
                    accountFromId: row.accountFromId,
                    accountToId: row.accountToId,
                    createdAt: row.createdAt,
                    refId: Number(row.id),
                    isArchived: row.isArchived,
                })),
                override,
            );
        }

        if (plan.restoreClientIds.length) {
            await query(`UPDATE ${schema}.clients SET ${TRASH_CLEAR} WHERE id = ANY($1::bigint[]) AND deleted_at IS NOT NULL`, [plan.restoreClientIds], executor);
        }
        if (plan.restoreAccountIds.length) {
            try {
                await query(`UPDATE ${schema}.client_accounts SET ${TRASH_CLEAR} WHERE id = ANY($1::bigint[]) AND deleted_at IS NOT NULL`, [plan.restoreAccountIds], executor);
            } catch (error) {
                // The planner already checked for a live twin; this only fires if one was created
                // between that check and here.
                if (error?.code === '23505') {
                    throw new Error('One of these accounts was re-created while restoring. Refresh the Trash and try again.');
                }
                throw error;
            }
        }
        if (plan.restoreTransactionIds.length) {
            // Same scope as the 'delete' entries: only single/bulk transaction deletes are in the
            // per-row history, so only their restores are.
            if (isTransactionRestore) {
                for (const id of plan.restoreTransactionIds) {
                    await recordTransactionHistory(app, schema, id, 'restore', executor);
                }
            }
            await query(`UPDATE ${schema}.transactions SET ${TRASH_CLEAR} WHERE id = ANY($1::bigint[]) AND deleted_at IS NOT NULL`, [plan.restoreTransactionIds], executor);
        }

        const touchedBatchIds = batch ? [batch.id] : [...new Set(restoredTransactions.map((row) => row.batchId).filter((id) => id != null))];
        await deleteEmptyTrashBatches(schema, touchedBatchIds, executor);

        return {
            ok: true,
            restored: {
                clients: plan.restoreClientIds.length,
                accounts: plan.restoreAccountIds.length,
                transactions: plan.restoreTransactionIds.length,
            },
            blockedCount: plan.blocked.length,
            // Capped: a "restore all transactions" blocked by one deleted client could otherwise
            // ship thousands of entries the UI only summarises anyway.
            blocked: plan.blocked.slice(0, 50),
        };
    });
}

// Hard-deletes trashed rows matching `condition` (which must include deleted_at IS NOT NULL),
// children before parents. The existing ON DELETE CASCADEs still apply (ignored anomalies,
// reconciliations, distribution locations), and by the soft-delete invariants they can only
// ever reach rows that are themselves already in the Trash.
async function hardDeleteTrashed(schema, condition, params, executor, { transactionsOnly = false } = {}) {
    const transactions = await query(`DELETE FROM ${schema}.transactions WHERE ${condition}`, params, executor);
    if (transactionsOnly) {
        return { transactions: transactions.rowCount || 0, accounts: 0, clients: 0 };
    }
    const accounts = await query(`DELETE FROM ${schema}.client_accounts WHERE ${condition}`, params, executor);
    const clients = await query(`DELETE FROM ${schema}.clients WHERE ${condition}`, params, executor);
    return { transactions: transactions.rowCount || 0, accounts: accounts.rowCount || 0, clients: clients.rowCount || 0 };
}

// "Delete permanently" / "Empty Trash" — owner/admin only (route.ts). No 'purge' history row:
// the 'delete' snapshot already recorded when the row was trashed is the surviving audit copy.
async function purgeTrash(app, payload) {
    const { schema } = await getSchemaInfo(app);
    const all = payload?.all === true;
    const batchIds = Array.isArray(payload?.batchIds) ? [...new Set(payload.batchIds.map(Number).filter((id) => Number.isFinite(id)))] : [];
    const transactionIds = Array.isArray(payload?.transactionIds)
        ? [...new Set(payload.transactionIds.map(Number).filter((id) => Number.isFinite(id)))]
        : [];
    if (!all && !batchIds.length && !transactionIds.length) {
        throw new Error('Nothing to delete was selected.');
    }

    return withTransaction(async (executor) => {
        if (all) {
            const counts = await hardDeleteTrashed(schema, 'deleted_at IS NOT NULL', [], executor);
            await deleteEmptyTrashBatches(schema, null, executor);
            return { ok: true, ...counts };
        }
        if (batchIds.length) {
            const counts = await hardDeleteTrashed(schema, 'deleted_at IS NOT NULL AND delete_batch_id = ANY($1::bigint[])', [batchIds], executor);
            await deleteEmptyTrashBatches(schema, batchIds, executor);
            return { ok: true, ...counts };
        }
        const affected = await query(
            `SELECT DISTINCT delete_batch_id AS "batchId" FROM ${schema}.transactions WHERE id = ANY($1::bigint[]) AND deleted_at IS NOT NULL`,
            [transactionIds],
            executor,
        );
        const counts = await hardDeleteTrashed(schema, 'deleted_at IS NOT NULL AND id = ANY($1::bigint[])', [transactionIds], executor, { transactionsOnly: true });
        await deleteEmptyTrashBatches(schema, affected.rows.map((row) => row.batchId).filter((id) => id != null), executor);
        return { ok: true, ...counts };
    });
}

// Per-process memo so a busy workspace doesn't even ask the database more than hourly.
const trashPurgeCheckedAt = new Map();

// The 30-day expiry. Called lazily (after getWorkspaceSnapshot responds, and before listTrash),
// not from a cron: there is no cron infrastructure, and per-workspace schemas would make one
// enumerate every workspace. An idle workspace just keeps expired rows until its next visit,
// which is harmless — listTrash hides anything past the window regardless. The once-a-day claim
// on workspace_settings.trash_purged_at runs inside the purge's own transaction, so concurrent
// instances can't both run it and a failed purge doesn't burn the day's claim.
async function purgeExpiredTrash(app) {
    const { schema } = await getSchemaInfo(app);
    const now = Date.now();
    if (now - (trashPurgeCheckedAt.get(schema) || 0) < 60 * 60 * 1000) {
        return { ok: true, skipped: true };
    }
    trashPurgeCheckedAt.set(schema, now);

    return withTransaction(async (executor) => {
        const claim = await query(
            `INSERT INTO ${schema}.workspace_settings (id, trash_purged_at) VALUES (1, NOW())
             ON CONFLICT (id) DO UPDATE SET trash_purged_at = NOW()
             WHERE ${schema}.workspace_settings.trash_purged_at IS NULL
                OR ${schema}.workspace_settings.trash_purged_at < NOW() - INTERVAL '1 day'
             RETURNING 1`,
            [],
            executor,
        );
        if (!claim.rows.length) {
            return { ok: true, skipped: true };
        }
        const counts = await hardDeleteTrashed(schema, 'deleted_at IS NOT NULL AND deleted_at < NOW() - make_interval(days => $1)', [TRASH_RETENTION_DAYS], executor);
        await deleteEmptyTrashBatches(schema, null, executor);
        return { ok: true, ...counts };
    });
}

// The Trash, grouped by delete action, newest first. Owner/admin see everything; a member sees
// only the single/bulk transaction deletes they made themselves — exactly what restoreTrash will
// let them restore. Returns raw deleted_by ids; the route resolves them to names.
async function listTrash(app) {
    const { schema } = await getSchemaInfo(app);
    try {
        await purgeExpiredTrash(app);
    } catch (error) {
        console.error('[db] purgeExpiredTrash failed', error);
    }

    const isManager = app?.role === 'owner' || app?.role === 'admin';
    const params = isManager ? [TRASH_RETENTION_DAYS] : [TRASH_RETENTION_DAYS, app?.userId || '', TRASH_TRANSACTION_KINDS];
    const batchResult = await query(
        `
            SELECT
                b.id,
                b.kind,
                b.label,
                b.deleted_by AS "deletedBy",
                b.deleted_at AS "deletedAt",
                (SELECT COUNT(*) FROM ${schema}.clients x WHERE x.delete_batch_id = b.id AND x.deleted_at IS NOT NULL)::int AS "clientCount",
                (SELECT COUNT(*) FROM ${schema}.client_accounts x WHERE x.delete_batch_id = b.id AND x.deleted_at IS NOT NULL)::int AS "accountCount",
                (SELECT COUNT(*) FROM ${schema}.transactions x WHERE x.delete_batch_id = b.id AND x.deleted_at IS NOT NULL)::int AS "transactionCount",
                (SELECT MIN(x.created_at) FROM ${schema}.transactions x WHERE x.delete_batch_id = b.id AND x.deleted_at IS NOT NULL AND x.is_archived = FALSE) AS "earliestCreatedAt"
            FROM ${schema}.trash_batches b
            WHERE b.deleted_at > NOW() - make_interval(days => $1)
            ${isManager ? '' : 'AND b.deleted_by = $2 AND b.kind = ANY($3::text[])'}
            ORDER BY b.deleted_at DESC, b.id DESC
            LIMIT 200
        `,
        params,
    );
    const batches = batchResult.rows.filter((row) => row.clientCount + row.accountCount + row.transactionCount > 0);
    const batchIds = batches.map((row) => row.id);
    const base = { retentionDays: TRASH_RETENTION_DAYS, serverNow: new Date().toISOString() };
    if (!batchIds.length) {
        return { ...base, batches: [], transactions: [], transactionsTruncated: false };
    }

    // Up to 20 newest rows per batch — enough to recognise what was deleted without shipping a
    // whole "delete all" batch.
    const previewResult = await query(
        `
            SELECT * FROM (
                SELECT
                    t.id,
                    t.delete_batch_id AS "batchId",
                    t.created_at AS "createdAt",
                    t.amount,
                    t.type,
                    cur.code AS "currencyCode",
                    COALESCE(c_from.name, '') AS "clientFromName",
                    COALESCE(c_to.name, '') AS "clientToName",
                    COALESCE(t.counter_party, '') AS "counterParty",
                    t.description,
                    CASE WHEN t.is_archived THEN 1 ELSE 0 END AS "isArchived",
                    ROW_NUMBER() OVER (PARTITION BY t.delete_batch_id ORDER BY t.created_at DESC, t.id DESC) AS rn
                FROM ${schema}.transactions t
                JOIN ${schema}.currencies cur ON cur.id = t.currency_id
                LEFT JOIN ${schema}.client_accounts ca_from ON ca_from.id = t.account_from_id
                LEFT JOIN ${schema}.clients c_from ON c_from.id = ca_from.client_id
                LEFT JOIN ${schema}.client_accounts ca_to ON ca_to.id = t.account_to_id
                LEFT JOIN ${schema}.clients c_to ON c_to.id = ca_to.client_id
                WHERE t.delete_batch_id = ANY($1::bigint[]) AND t.deleted_at IS NOT NULL
            ) ranked
            WHERE rn <= 20
            ORDER BY "createdAt" DESC, id DESC
        `,
        [batchIds],
    );

    // Transactions a Restore would currently hold back because an account on one side is in the
    // Trash under a DIFFERENT delete — the same rule trashPlanner applies, as a count plus the
    // blocking clients' names ("restore X first"). Ignores the rarer account_exists conflict,
    // which the restore itself reports.
    const blockedResult = await query(
        `
            SELECT "batchId", COUNT(*)::int AS "blockedCount",
                   ARRAY_REMOVE(ARRAY_AGG(DISTINCT blocker), NULL) AS "blockedBy"
            FROM (
                SELECT
                    t.delete_batch_id AS "batchId",
                    CASE
                        WHEN t.account_from_id IS NOT NULL
                             AND NOT ((fa.deleted_at IS NULL OR fa.delete_batch_id = t.delete_batch_id)
                                      AND (fc.deleted_at IS NULL OR fc.delete_batch_id = t.delete_batch_id))
                            THEN fc.name
                        WHEN t.account_to_id IS NOT NULL
                             AND NOT ((ta.deleted_at IS NULL OR ta.delete_batch_id = t.delete_batch_id)
                                      AND (tc.deleted_at IS NULL OR tc.delete_batch_id = t.delete_batch_id))
                            THEN tc.name
                    END AS blocker
                FROM ${schema}.transactions t
                LEFT JOIN ${schema}.client_accounts fa ON fa.id = t.account_from_id
                LEFT JOIN ${schema}.clients fc ON fc.id = fa.client_id
                LEFT JOIN ${schema}.client_accounts ta ON ta.id = t.account_to_id
                LEFT JOIN ${schema}.clients tc ON tc.id = ta.client_id
                WHERE t.delete_batch_id = ANY($1::bigint[]) AND t.deleted_at IS NOT NULL
            ) sides
            WHERE blocker IS NOT NULL
            GROUP BY "batchId"
        `,
        [batchIds],
    );
    const blockedByBatch = new Map(blockedResult.rows.map((row) => [row.batchId, row]));

    // Whether restoring would put rows back at or before a reconciled balance, so the UI can ask
    // before sending the override the backstop requires. Only rows on reconciled accounts are
    // fetched, which keeps this small even for a "delete all" batch.
    const boundaries = await getActiveReconciliationBoundaries(schema);
    const reconciledBatchIds = new Set();
    const reconciledTransactionIds = new Set();
    if (boundaries.size) {
        const reconciledAccountIds = [...boundaries.keys()];
        const candidates = await query(
            `SELECT id, delete_batch_id AS "batchId", account_from_id AS "accountFromId", account_to_id AS "accountToId", created_at AS "createdAt"
             FROM ${schema}.transactions
             WHERE delete_batch_id = ANY($1::bigint[]) AND deleted_at IS NOT NULL AND is_archived = FALSE
               AND (account_from_id = ANY($2::bigint[]) OR account_to_id = ANY($2::bigint[]))`,
            [batchIds, reconciledAccountIds],
        );
        // Checked per row (not stopping at the batch's first hit) so the Trash's transactions
        // table can flag each row a single-row Restore would need the override for.
        for (const row of candidates.rows) {
            const touches = [row.accountFromId, row.accountToId].some((accountId) => {
                const boundary = accountId != null ? boundaries.get(accountId) : null;
                return Boolean(boundary) && isReconciledMemberServer(row.createdAt, Number(row.id), boundary);
            });
            if (touches) {
                reconciledBatchIds.add(row.batchId);
                reconciledTransactionIds.add(Number(row.id));
            }
        }
    }

    // Every trashed transaction of the listed batches, with the same columns the Transactions
    // table shows, for the Trash's table view. Newest delete first; capped so a "delete all" of a
    // large workspace can't ship an unbounded payload — `transactionsTruncated` says when it did.
    const transactionResult = await query(
        `
            SELECT
                t.id,
                t.delete_batch_id AS "batchId",
                b.kind AS "batchKind",
                t.deleted_by AS "deletedBy",
                t.deleted_at AS "deletedAt",
                t.account_from_id AS "accountFromId",
                COALESCE(c_from.name, '') AS "clientFromName",
                COALESCE(acur_from.code, '') AS "accountFromCurrencyCode",
                COALESCE(acur_from.symbol, '') AS "accountFromCurrencySymbol",
                t.account_to_id AS "accountToId",
                COALESCE(c_to.name, '') AS "clientToName",
                COALESCE(acur_to.code, '') AS "accountToCurrencyCode",
                COALESCE(acur_to.symbol, '') AS "accountToCurrencySymbol",
                cur.code AS "currencyCode",
                cur.symbol AS "currencySymbol",
                t.amount,
                t.type,
                t.exchange_rate_from AS "exchangeRateFrom",
                t.commission_from AS "commissionFrom",
                t.exchange_rate_to AS "exchangeRateTo",
                t.commission_to AS "commissionTo",
                CASE WHEN t.exchange_rate_from_reversed THEN 1 ELSE 0 END AS "exchangeRateFromReversed",
                CASE WHEN t.exchange_rate_to_reversed THEN 1 ELSE 0 END AS "exchangeRateToReversed",
                t.charges,
                chcur.code AS "chargesCurrencyCode",
                chcur.symbol AS "chargesCurrencySymbol",
                t.charges_payer AS "chargesPayer",
                t.charges2,
                chcur2.code AS "charges2CurrencyCode",
                chcur2.symbol AS "charges2CurrencySymbol",
                t.charges2_payer AS "chargesPayer2",
                t.description,
                COALESCE(t.counter_party, '') AS "counterParty",
                CASE WHEN t.is_archived THEN 1 ELSE 0 END AS "isArchived",
                t.created_at AS "createdAt"
            FROM ${schema}.transactions t
            JOIN ${schema}.trash_batches b ON b.id = t.delete_batch_id
            LEFT JOIN ${schema}.client_accounts ca_from ON ca_from.id = t.account_from_id
            LEFT JOIN ${schema}.clients c_from ON c_from.id = ca_from.client_id
            LEFT JOIN ${schema}.currencies acur_from ON acur_from.id = ca_from.currency_id
            LEFT JOIN ${schema}.client_accounts ca_to ON ca_to.id = t.account_to_id
            LEFT JOIN ${schema}.clients c_to ON c_to.id = ca_to.client_id
            LEFT JOIN ${schema}.currencies acur_to ON acur_to.id = ca_to.currency_id
            JOIN ${schema}.currencies cur ON cur.id = t.currency_id
            LEFT JOIN ${schema}.currencies chcur ON chcur.id = t.charges_currency_id
            LEFT JOIN ${schema}.currencies chcur2 ON chcur2.id = t.charges2_currency_id
            WHERE t.delete_batch_id = ANY($1::bigint[]) AND t.deleted_at IS NOT NULL
            ORDER BY t.deleted_at DESC, t.created_at DESC, t.id DESC
            LIMIT $2
        `,
        [batchIds, TRASH_TABLE_ROW_LIMIT + 1],
    );
    const transactionsTruncated = transactionResult.rows.length > TRASH_TABLE_ROW_LIMIT;

    const pastLockOn = Boolean(app?.todayKey) && (await isPastEditLockEnabled(app));
    const previewsByBatch = new Map();
    for (const row of previewResult.rows) {
        delete row.rn;
        if (!previewsByBatch.has(row.batchId)) previewsByBatch.set(row.batchId, []);
        previewsByBatch.get(row.batchId).push(row);
    }

    return {
        ...base,
        batches: batches.map((row) => {
            const blocked = blockedByBatch.get(row.id);
            const isTransactionKind = TRASH_TRANSACTION_KINDS.includes(row.kind);
            return {
                id: row.id,
                kind: row.kind,
                label: row.label,
                deletedBy: row.deletedBy,
                deletedAt: row.deletedAt,
                counts: { clients: row.clientCount, accounts: row.accountCount, transactions: row.transactionCount },
                blockedCount: blocked?.blockedCount || 0,
                blockedBy: blocked?.blockedBy || [],
                touchesReconciled: reconciledBatchIds.has(row.id),
                // Only transaction restores answer to the past-edit lock (see restoreTrash).
                pastEditLocked:
                    isTransactionKind && pastLockOn && row.earliestCreatedAt != null && createdAtDateKey(row.earliestCreatedAt) < app.todayKey,
                preview: previewsByBatch.get(row.id) || [],
            };
        }),
        transactions: transactionResult.rows.slice(0, TRASH_TABLE_ROW_LIMIT).map((row) => ({
            ...row,
            touchesReconciled: reconciledTransactionIds.has(Number(row.id)),
            // The per-row form of the batch's flag: restoreTrash refuses a live (non-archive) row
            // dated before today while the past-edit lock is on.
            pastEditLocked: pastLockOn && !row.isArchived && createdAtDateKey(row.createdAt) < app.todayKey,
        })),
        transactionsTruncated,
    };
}

async function listReconciliations(app) {
    const { schema } = await getSchemaInfo(app);
    const isMember = app?.role === 'member';
    const result = await query(
        `
            SELECT
                r.id,
                r.account_id AS "accountId",
                r.anchor_transaction_id AS "anchorTransactionId",
                r.anchor_date AS "anchorDate",
                r.locked_transaction_ids AS "lockedTransactionIds",
                r.balance,
                r.note,
                r.created_at AS "createdAt"
            FROM ${schema}.reconciliations r
            JOIN ${schema}.client_accounts ca ON ca.id = r.account_id
            JOIN ${schema}.clients c ON c.id = ca.client_id
            WHERE ca.deleted_at IS NULL
            ${isMember ? `AND (c.is_system = FALSE OR (c.system_kind = 'cashbox' AND c.owner_user_id = $1))` : ''}
            ORDER BY r.anchor_date ASC, r.anchor_transaction_id ASC
        `,
        isMember ? [app.userId] : [],
    );
    return result.rows;
}

async function createReconciliation(app, { accountId, anchorTransactionId, anchorDate, balance, note, lockedTransactionIds }) {
    const { schema } = await getSchemaInfo(app);
    if (!accountId) throw new Error('Account is required.');
    if (!anchorTransactionId) throw new Error('A ledger row to reconcile is required.');
    if (!anchorDate) throw new Error('The reconciled row date is required.');
    if (!Array.isArray(lockedTransactionIds) || lockedTransactionIds.length === 0) throw new Error('The reconciled row set is required.');
    await assertMemberCanWriteAccount(app, accountId);
    await assertAccountsLive(schema, [accountId]);
    await assertTransactionLive(schema, anchorTransactionId);
    const result = await query(
        `INSERT INTO ${schema}.reconciliations (account_id, anchor_transaction_id, anchor_date, balance, note, locked_transaction_ids)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [accountId, anchorTransactionId, anchorDate, balance ?? 0, note?.trim() || '', lockedTransactionIds],
    );
    return result.rows[0];
}

// Re-points an existing reconciliation at the balance that now stands above its ✓ row, with
// the membership snapshot that produces it. Reordering rows inside the set never needs this —
// membership is frozen precisely so it doesn't — but a drag that moves a row ACROSS the ✓ line
// genuinely changes what the agreed number is a sum of, and the ledger warns with the old and
// new figure and calls this once the user accepts (see onLedgerRowDrop). anchor_date is left
// alone: the day the balance was agreed on does not move.
async function updateReconciliation(app, { id, balance, lockedTransactionIds }) {
    if (!id) throw new Error('Reconciliation id is required.');
    if (!Array.isArray(lockedTransactionIds) || lockedTransactionIds.length === 0) {
        throw new Error('The reconciled row set is required.');
    }
    const { schema } = await getSchemaInfo(app);
    const existing = await query(`SELECT account_id AS "accountId" FROM ${schema}.reconciliations WHERE id = $1`, [id]);
    await assertMemberCanWriteAccount(app, existing.rows[0]?.accountId);
    await query(
        `UPDATE ${schema}.reconciliations SET balance = $1, locked_transaction_ids = $2 WHERE id = $3`,
        [balance ?? 0, lockedTransactionIds, id],
    );
}

async function deleteReconciliation(app, id) {
    const { schema } = await getSchemaInfo(app);
    const existing = await query(`SELECT account_id AS "accountId" FROM ${schema}.reconciliations WHERE id = $1`, [id]);
    await assertMemberCanWriteAccount(app, existing.rows[0]?.accountId);
    await query(`DELETE FROM ${schema}.reconciliations WHERE id = $1`, [id]);
}

async function listIgnoredAnomalies(app) {
    const { schema } = await getSchemaInfo(app);
    const isMember = app?.role === 'member';
    const result = await query(
        `
            SELECT
                ia.id,
                ia.kind,
                ia.transaction_id AS "transactionId",
                ia.account_id AS "accountId",
                ia.scope,
                ia.created_at AS "createdAt"
            FROM ${schema}.ignored_anomalies ia
            JOIN ${schema}.client_accounts ca ON ca.id = ia.account_id
            JOIN ${schema}.clients c ON c.id = ca.client_id
            -- A dismissal stays attached to its trashed transaction (and comes back with it on
            -- restore); it just isn't served while the row is in the Trash.
            JOIN ${schema}.transactions t ON t.id = ia.transaction_id
            WHERE ca.deleted_at IS NULL AND t.deleted_at IS NULL
            ${isMember ? `AND (c.is_system = FALSE OR (c.system_kind = 'cashbox' AND c.owner_user_id = $1))` : ''}
            ORDER BY ia.created_at ASC
        `,
        isMember ? [app.userId] : [],
    );
    return result.rows;
}

async function createIgnoredAnomaly(app, { kind, transactionId, accountId, scope }) {
    const { schema } = await getSchemaInfo(app);
    if (kind !== 'rate' && kind !== 'commission' && kind !== 'pendingRate') throw new Error('Invalid anomaly kind.');
    if (!transactionId) throw new Error('A transaction is required.');
    if (!accountId) throw new Error('An account is required.');
    const resolvedScope = scope === 'description' || (scope === 'market' && kind === 'rate') ? scope : 'row';
    await assertMemberCanWriteAccount(app, accountId);
    await assertAccountsLive(schema, [accountId]);
    await assertTransactionLive(schema, transactionId);
    const result = await query(
        `INSERT INTO ${schema}.ignored_anomalies (kind, transaction_id, account_id, scope)
         VALUES ($1, $2, $3, $4)
         -- DO UPDATE, not DO NOTHING: a row already dismissed on its own can later be widened to
         -- speak for its whole description group, and DO NOTHING would silently drop that change.
         ON CONFLICT (kind, transaction_id, account_id) DO UPDATE SET scope = EXCLUDED.scope
         RETURNING id`,
        [kind, transactionId, accountId, resolvedScope],
    );
    return result.rows[0] ?? { id: null };
}

async function deleteIgnoredAnomaly(app, id) {
    const { schema } = await getSchemaInfo(app);
    const existing = await query(`SELECT account_id AS "accountId" FROM ${schema}.ignored_anomalies WHERE id = $1`, [id]);
    await assertMemberCanWriteAccount(app, existing.rows[0]?.accountId);
    await query(`DELETE FROM ${schema}.ignored_anomalies WHERE id = $1`, [id]);
}

// Full history — the client resolves "nearest earlier explicit day" itself (same
// fetch-everything-compute-client-side philosophy as transaction/balance replay).
async function listHarvestRates(app) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(`
        SELECT
            id,
            day,
            organization_id AS "organizationId",
            currency_id AS "currencyId",
            rate
        FROM ${schema}.harvest_rates
        ORDER BY day ASC
    `);
    return result.rows;
}

// Upserts a positive rate, or DELETEs the row when rate is blank/invalid — so
// clearing a day's price reverts it to the inherited (nearest earlier day's)
// value instead of saving an explicit "no price".
async function saveHarvestRate(app, { day, organizationId, currencyId, rate }) {
    if (!day) throw new Error('Day is required.');
    if (!currencyId) throw new Error('Currency is required.');
    const { schema } = await getSchemaInfo(app);
    const orgId = organizationId ?? null;
    const numericRate = Number(rate);

    if (rate == null || rate === '' || !Number.isFinite(numericRate) || numericRate <= 0) {
        await query(
            `DELETE FROM ${schema}.harvest_rates
             WHERE day = $1 AND currency_id = $2 AND COALESCE(organization_id, -1) = COALESCE($3::int, -1)`,
            [day, currencyId, orgId],
        );
        return { ok: true, deleted: true };
    }

    const result = await query(
        `INSERT INTO ${schema}.harvest_rates (day, organization_id, currency_id, rate)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (day, currency_id, (COALESCE(organization_id, -1)))
         DO UPDATE SET rate = EXCLUDED.rate, updated_at = NOW()
         RETURNING id, day, organization_id AS "organizationId", currency_id AS "currencyId", rate`,
        [day, orgId, currencyId, numericRate],
    );
    return { ok: true, row: result.rows[0] };
}

// Every currency with an explicit write-off margin. A currency with no row here falls back
// to SMALL_BALANCE_THRESHOLD client-side (see accountBalances.ts's resolveWriteOffThreshold).
async function listWriteOffMargins(app) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(`
        SELECT id, currency_id AS "currencyId", threshold
        FROM ${schema}.write_off_margins
        ORDER BY currency_id ASC
    `);
    return result.rows;
}

// Upserts a positive threshold, or DELETEs the row when blank/invalid/<=0 — reverting
// that currency to the shared default instead of saving a meaningless explicit value.
async function saveWriteOffMargin(app, { currencyId, threshold }) {
    if (!currencyId) throw new Error('Currency is required.');
    const { schema } = await getSchemaInfo(app);
    const numericThreshold = Number(threshold);

    if (threshold == null || threshold === '' || !Number.isFinite(numericThreshold) || numericThreshold <= 0) {
        await query(`DELETE FROM ${schema}.write_off_margins WHERE currency_id = $1`, [currencyId]);
        return { ok: true, deleted: true };
    }

    const result = await query(
        `INSERT INTO ${schema}.write_off_margins (currency_id, threshold)
         VALUES ($1, $2)
         ON CONFLICT (currency_id)
         DO UPDATE SET threshold = EXCLUDED.threshold, updated_at = NOW()
         RETURNING id, currency_id AS "currencyId", threshold`,
        [currencyId, numericThreshold],
    );
    return { ok: true, row: result.rows[0] };
}

// Deletes many transactions in a single round-trip so the UI doesn't have to fire one
// request per selected row.
async function deleteTransactionsBulk(app, payload) {
    const { schema } = await getSchemaInfo(app);
    const transactionIds = (payload?.transactionIds || []).map(Number).filter((id) => Number.isFinite(id));

    if (!transactionIds.length) {
        return { ok: true, deleted: 0 };
    }

    const existing = await query(
        `SELECT id, created_at AS "createdAt", account_from_id AS "accountFromId", account_to_id AS "accountToId" FROM ${schema}.transactions WHERE id = ANY($1::bigint[]) AND is_archived = FALSE AND deleted_at IS NULL`,
        [transactionIds],
    );
    await assertPastEditAllowed(app, app.todayKey, ...existing.rows.map((r) => r.createdAt));
    for (const row of existing.rows) {
        await assertMemberCanWriteTransaction(app, { accountFromId: row.accountFromId, accountToId: row.accountToId });
    }
    await assertReconciliationNotViolated(
        app,
        existing.rows.map((row) => ({ accountFromId: row.accountFromId, accountToId: row.accountToId, createdAt: row.createdAt, refId: row.id, isArchived: false })),
        Boolean(payload?.acknowledgeReconciliationOverride),
    );

    // Snapshot then delete, in one transaction, exactly as deleteTransaction does — this path
    // (the ledger's and the table's multi-select delete) previously issued the DELETE on its own
    // and left no audit trail at all, so bulk deletion was the one way to remove transactions
    // without a trace. Per-row recordTransactionHistory rather than a single INSERT..SELECT
    // because it is the same call the single-row path uses, which keeps the stored snapshot
    // shape identical for both; TransactionHistorySection reads those raw snake_case columns.
    //
    // Snapshots every requested live id, not just existing.rows: that SELECT above filters to
    // is_archived = FALSE for the guard checks, while the Trash takes archived rows too. Rows
    // already in the Trash are skipped entirely — they keep their original batch and history.
    return withTransaction(async (client) => {
        const live = await query(
            `SELECT id FROM ${schema}.transactions WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL FOR UPDATE`,
            [transactionIds],
            client,
        );
        const liveIds = live.rows.map((row) => row.id);
        if (!liveIds.length) {
            return { ok: true, deleted: 0, batchId: null, count: 0 };
        }
        for (const transactionId of liveIds) {
            await recordTransactionHistory(app, schema, transactionId, 'delete', client);
        }
        const batchId = await createTrashBatch(schema, { kind: 'transactions', label: '', userId: app?.userId }, client);
        await query(
            `UPDATE ${schema}.transactions SET ${TRASH_STAMP} WHERE id = ANY($3::bigint[]) AND deleted_at IS NULL`,
            [app?.userId || null, batchId, liveIds],
            client,
        );
        return { ok: true, deleted: liveIds.length, batchId, count: liveIds.length };
    });
}

// Tables that make up a full workspace backup, listed in dependency order
// (parents before children) so a restore can insert them sequentially.
//
// Trashed rows (deleted_at set) are exported as-is, and trash_batches with them: excluding them
// would break the foreign keys of rows that still point at them (reconciliations,
// distribution_locations), and keeping them means a restored backup reproduces the Trash exactly,
// with the 30-day countdown continuing from each row's original deleted_at. Older backups predate
// the soft-delete columns, so their rows simply import as live.
const BACKUP_TABLES = ['organizations', 'currencies', 'clients', 'client_accounts', 'distribution_locations', 'transactions', 'reconciliations', 'harvest_rates', 'user_table_settings', 'trash_batches', 'sticky_notes'];

const BACKUP_FORMAT = 'arkam-backup';
const BACKUP_VERSION = 1;

// Dumps every row of every workspace table (raw column names, original ids
// preserved) so the result can later be re-imported by importWorkspaceData.
async function exportWorkspaceData(app) {
    const { schema, schemaName } = await getSchemaInfo(app);
    const metadata = getDatabaseMetadata();

    const tables = {};
    for (const table of BACKUP_TABLES) {
        const result = await query(`SELECT * FROM ${schema}.${quoteIdentifier(table)} ORDER BY id ASC`);
        tables[table] = result.rows;
    }

    return {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        exportedAt: new Date().toISOString(),
        database: metadata.database,
        schema: schemaName,
        tables,
    };
}

// Replaces the entire workspace dataset with the contents of a backup produced
// by exportWorkspaceData. Runs in a single transaction: every table is cleared
// (children first) and rebuilt (parents first), then identity sequences are
// realigned to the restored ids so future inserts don't collide.
async function importWorkspaceData(app, backup) {
    if (!backup || typeof backup !== 'object' || backup.format !== BACKUP_FORMAT || !backup.tables || typeof backup.tables !== 'object') {
        throw new Error('Invalid or unrecognized backup file.');
    }

    const { schema, schemaName } = await getSchemaInfo(app);

    await withTransaction(async (client) => {
        // Clear existing data, children before parents, to satisfy FK constraints.
        for (const table of [...BACKUP_TABLES].reverse()) {
            await query(`DELETE FROM ${schema}.${quoteIdentifier(table)}`, [], client);
        }

        // The audit trail is scoped to the transaction rows being replaced, and it is not part
        // of BACKUP_TABLES (history would balloon every backup, and older backups predate the
        // table entirely). It has to be cleared here rather than left behind: the restore below
        // re-inserts transactions with their ORIGINAL ids, so any surviving history row would
        // silently re-attach itself to whatever different transaction now holds that id —
        // attributing one transaction's edits to another. Dropping it is the honest outcome;
        // a restore is a replacement of the workspace's history, not an addition to it.
        await query(`DELETE FROM ${schema}.transaction_history`, [], client);

        // Re-insert, parents before children, preserving original ids. Rows are
        // grouped by column signature (normally one group since backups come from
        // SELECT *) and inserted in batched multi-row statements so a large
        // workspace restores in a few queries instead of one query per row.
        for (const table of BACKUP_TABLES) {
            const rows = Array.isArray(backup.tables[table]) ? backup.tables[table] : [];

            const groups = new Map();
            for (const row of rows) {
                if (!row || typeof row !== 'object') continue;
                const columns = Object.keys(row);
                if (!columns.length) continue;
                const signature = columns.join(' ');
                let group = groups.get(signature);
                if (!group) {
                    group = { columns, rows: [] };
                    groups.set(signature, group);
                }
                group.rows.push(row);
            }

            for (const { columns, rows: groupRows } of groups.values()) {
                const quotedColumns = columns.map((column) => quoteIdentifier(column)).join(', ');
                // Stay under Postgres's 65535 bound-parameter limit per statement.
                const maxRowsPerBatch = Math.max(1, Math.floor(60000 / columns.length));

                for (let start = 0; start < groupRows.length; start += maxRowsPerBatch) {
                    const batch = groupRows.slice(start, start + maxRowsPerBatch);
                    const values = [];
                    const tuples = batch.map((row) => {
                        const placeholders = columns.map((column) => {
                            values.push(row[column]);
                            return `$${values.length}`;
                        });
                        return `(${placeholders.join(', ')})`;
                    });

                    await query(
                        `INSERT INTO ${schema}.${quoteIdentifier(table)} (${quotedColumns}) VALUES ${tuples.join(', ')}`,
                        values,
                        client,
                    );
                }
            }

            // Realign the identity sequence so the next generated id is max(id) + 1.
            await query(
                `SELECT setval(
                    pg_get_serial_sequence($1, 'id'),
                    (SELECT COALESCE(MAX(id), 0) FROM ${schema}.${quoteIdentifier(table)}) + 1,
                    false
                 )`,
                [`${schemaName}.${table}`],
                client,
            );
        }

        // Backups from before the catalog_code column carry no such key. Every currency in them
        // came from the built-in catalog (custom currencies didn't exist yet, nor did renaming),
        // so each one's catalog code is its own code. Left NULL they'd all read as custom: no
        // localized names, and a reseed would add a second copy of each.
        const backupCurrencies = Array.isArray(backup.tables.currencies) ? backup.tables.currencies : [];
        const legacyCurrencyIds = backupCurrencies
            .filter((row) => row && typeof row === 'object' && !('catalog_code' in row) && row.id != null)
            .map((row) => row.id);
        if (legacyCurrencyIds.length) {
            await query(`UPDATE ${schema}.currencies SET catalog_code = code WHERE id = ANY($1::int[])`, [legacyCurrencyIds], client);
        }
    });

    return { ok: true };
}

// Maps a camelCase transaction payload field to the value for a given DB column.
function txColValue(col, row, now) {
    switch (col) {
        case 'account_from_id': return row.accountFromId;
        case 'account_to_id': return row.accountToId;
        case 'currency_id': return row.currencyId ?? null;
        case 'amount': return row.amount;
        case 'type': return row.type || 'transfer';
        case 'exchange_rate_from': return row.exchangeRateFrom ?? 1;
        case 'commission_from': return row.commissionFrom ?? 0;
        case 'exchange_rate_to': return row.exchangeRateTo ?? 1;
        case 'commission_to': return row.commissionTo ?? 0;
        case 'exchange_rate_from_reversed': return row.exchangeRateFromReversed ? true : false;
        case 'exchange_rate_to_reversed': return row.exchangeRateToReversed ? true : false;
        case 'charges': return row.charges ?? 0;
        case 'charges_currency_id': return row.chargesCurrencyId ?? null;
        case 'charges_payer': return row.chargesPayer || '';
        case 'charges_exchange_rate': return row.chargesExchangeRate ?? 1;
        case 'charges_description': return row.chargesDescription || '';
        case 'charges2': return row.charges2 ?? 0;
        case 'charges2_currency_id': return row.charges2CurrencyId ?? null;
        case 'charges2_payer': return row.chargesPayer2 || '';
        case 'charges2_exchange_rate': return row.charges2ExchangeRate ?? 1;
        case 'charges2_description': return row.charges2Description || '';
        case 'description': return row.description?.trim() || '';
        case 'exchange_actual_amount': return row.exchangeActualAmount != null ? row.exchangeActualAmount : null;
        case 'archive_note': return row.archiveNote?.trim() || '';
        case 'is_archived': return row.isArchived ? true : false;
        case 'counter_party': return row.counterParty?.trim() || '';
        case 'created_at': return row.createdAt ?? now;
        default: return null;
    }
}

// Every imported field that lands in a DOUBLE PRECISION column.
//
// Postgres accepts the literals 'NaN', 'Infinity' and '-Infinity' in a double precision column,
// and node-postgres serializes the JS values to exactly those. One unparseable spreadsheet cell
// is therefore enough to store a poison number, and because balances are replayed by summing
// every row (accountBalances.ts), NaN then propagates to that account's balance, its
// organization's total, the overview, and the harvest figure — permanently, and with no error
// anywhere to say why the numbers stopped being numbers.
//
// schemas.ts deliberately validates only the envelope for this action and defers per-row checks
// here so the message can name the offending row, which is what an accountant importing a
// thousand-line spreadsheet actually needs. Until now there was no such check to defer to.
const NUMERIC_IMPORT_FIELDS = [
    'amount',
    'exchangeRateFrom',
    'commissionFrom',
    'exchangeRateTo',
    'commissionTo',
    'charges',
    'chargesExchangeRate',
    'charges2',
    'charges2ExchangeRate',
    'exchangeActualAmount',
];

// null/undefined/'' mean "not supplied" and fall back to the defaults in txColValue; anything
// else has to be a real, finite number.
function assertImportRowNumbersFinite(row, index) {
    for (const field of NUMERIC_IMPORT_FIELDS) {
        const value = row?.[field];
        if (value == null || value === '') continue;
        if (!Number.isFinite(Number(value))) {
            throw new Error(`Row ${index + 1}: "${field}" is not a valid number (${String(value)}).`);
        }
    }
}

// Inserts all reviewed import rows in bulk using multi-row INSERTs, reducing ~1000 HTTP
// round-trips to a single request.
async function bulkImportTransactions(app, { transactions = [] } = {}) {
    const { schema } = await getSchemaInfo(app);
    const now = new Date();

    // Before anything is written, so a bad row aborts the whole import rather than leaving a
    // partial one behind.
    transactions.forEach(assertImportRowNumbersFinite);
    await assertAccountsLive(schema, transactions.flatMap((row) => [row?.accountFromId, row?.accountToId]));

    if (transactions.length > 0) {
        const cols = [
            'account_from_id', 'account_to_id', 'currency_id', 'amount', 'type',
            'exchange_rate_from', 'commission_from', 'exchange_rate_to', 'commission_to',
            'exchange_rate_from_reversed', 'exchange_rate_to_reversed',
            'charges', 'charges_currency_id', 'charges_payer', 'charges_exchange_rate',
            'charges_description', 'description', 'exchange_actual_amount', 'archive_note', 'is_archived', 'counter_party', 'created_at',
            'charges2', 'charges2_currency_id', 'charges2_payer', 'charges2_exchange_rate', 'charges2_description',
        ];
        const quotedCols = cols.map((c) => `"${c}"`).join(', ');
        const maxBatch = Math.max(1, Math.floor(60000 / cols.length));
        await withTransaction(async (client) => {
            for (let i = 0; i < transactions.length; i += maxBatch) {
                const batch = transactions.slice(i, i + maxBatch);
                const values = [];
                const tuples = batch.map((row) => {
                    const placeholders = cols.map((col) => {
                        values.push(txColValue(col, row, now));
                        return `$${values.length}`;
                    });
                    return `(${placeholders.join(', ')})`;
                });
                await query(
                    `INSERT INTO ${schema}.transactions (${quotedCols}) VALUES ${tuples.join(', ')}`,
                    values,
                    client,
                );
            }
        });
    }

    return { createdTransactions: transactions.length };
}

// Workspace-wide shared UI settings (single row). Returns defaults when unset.
async function getWorkspaceSettings(app) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(
        `SELECT shared_enabled AS "sharedEnabled", settings, version, lock_past_edits AS "lockPastEdits", treasury_enabled AS "treasuryEnabled", review_engine AS "reviewEngine",
                pdf_row_hiding AS "pdfRowHiding"
         FROM ${schema}.workspace_settings WHERE id = 1`,
    );
    const row = result.rows[0];
    if (!row) {
        return { sharedEnabled: false, settings: {}, version: 0, lockPastEditsEnabled: false, treasuryEnabled: false, reviewEngine: {}, pdfRowHidingEnabled: false };
    }
    return {
        sharedEnabled: Boolean(row.sharedEnabled),
        settings: row.settings && typeof row.settings === 'object' ? row.settings : {},
        version: Number(row.version) || 0,
        lockPastEditsEnabled: Boolean(row.lockPastEdits),
        treasuryEnabled: Boolean(row.treasuryEnabled),
        // Passed through as stored; resolveReviewSettings on the client fills in and clamps it.
        reviewEngine: row.reviewEngine && typeof row.reviewEngine === 'object' ? row.reviewEngine : {},
        pdfRowHidingEnabled: Boolean(row.pdfRowHiding),
    };
}

// Toggles the "lock past-dated edits" workspace setting. Separate from saveWorkspaceSettings
// (which is owner-only) since this one is settable by owner OR admin — see route.ts's gate.
async function saveWorkspacePastEditLock(app, enabled) {
    const { schema } = await getSchemaInfo(app);
    await query(
        `INSERT INTO ${schema}.workspace_settings (id, lock_past_edits, updated_at)
         VALUES (1, $1, NOW())
         ON CONFLICT (id) DO UPDATE SET lock_past_edits = $1, updated_at = NOW()`,
        [Boolean(enabled)],
    );
    return { lockPastEditsEnabled: Boolean(enabled) };
}

// Toggles whether the Treasury & Cashbox nav item/page is shown at all — settable by owner
// OR admin (same gate as the past-edit lock; see route.ts). Does not touch the underlying
// Treasury/Cashbox clients/accounts, which persist regardless of this flag.
async function saveTreasuryEnabled(app, enabled) {
    const { schema } = await getSchemaInfo(app);
    await query(
        `INSERT INTO ${schema}.workspace_settings (id, treasury_enabled, updated_at)
         VALUES (1, $1, NOW())
         ON CONFLICT (id) DO UPDATE SET treasury_enabled = $1, updated_at = NOW()`,
        [Boolean(enabled)],
    );
    return { treasuryEnabled: Boolean(enabled) };
}

// Toggles the owner-only "hide rows from the PDF" feature (route.ts gates it to the owner).
// Turning it off doesn't clear the per-row flags: exports just stop honouring them, and the
// same rows come back hidden if the owner turns it on again.
async function savePdfRowHidingEnabled(app, enabled) {
    const { schema } = await getSchemaInfo(app);
    await query(
        `INSERT INTO ${schema}.workspace_settings (id, pdf_row_hiding, updated_at)
         VALUES (1, $1, NOW())
         ON CONFLICT (id) DO UPDATE SET pdf_row_hiding = $1, updated_at = NOW()`,
        [Boolean(enabled)],
    );
    return { pdfRowHidingEnabled: Boolean(enabled) };
}

// Saves the Second Accountant configuration (Settings > Second Accountant) — settable by owner
// OR admin, same gate as the past-edit lock and the Treasury toggle (see route.ts). Stored as an
// opaque JSON object: the shape lives in reviewSettings.ts on the client, which validates and
// clamps every field on read, so the server deliberately does not duplicate that schema here.
// It only refuses what would break the reader outright — anything that is not a plain object.
async function saveReviewEngineSettings(app, settings) {
    const { schema } = await getSchemaInfo(app);
    const payload = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
    await query(
        `INSERT INTO ${schema}.workspace_settings (id, review_engine, updated_at)
         VALUES (1, $1::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET review_engine = $1::jsonb, updated_at = NOW()`,
        [JSON.stringify(payload)],
    );
    return { reviewEngine: payload };
}

// Whether "lock past-dated edits" is currently on for this workspace.
async function isPastEditLockEnabled(app) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(`SELECT lock_past_edits AS "lockPastEdits" FROM ${schema}.workspace_settings WHERE id = 1`);
    return Boolean(result.rows[0]?.lockPastEdits);
}

// Normalizes a created_at value down to its yyyy-mm-dd date key. Accepts either a
// client-supplied naive wall-clock STRING (payload.createdAt, always a string) or a Date
// object (node-postgres parses TIMESTAMPTZ columns into Date instances when read fresh from
// a query, unlike the JSON-serialized strings the frontend deals with). For a Date, this
// reads UTC fields rather than local ones: the DB session runs in UTC and the stored digits
// ARE the user's local wall-clock time re-labeled as UTC (see shared/utils/date.ts's
// localWallClock/parseLocalWallClock) — reading local getFullYear() etc. here would
// reinterpret those digits through the SERVER's own timezone and shift the date.
function createdAtDateKey(value) {
    if (value instanceof Date) {
        const p = (n) => String(n).padStart(2, '0');
        return `${value.getUTCFullYear()}-${p(value.getUTCMonth() + 1)}-${p(value.getUTCDate())}`;
    }
    return typeof value === 'string' ? value.slice(0, 10) : '';
}

// Guards every transaction/adjustment create/update/delete against the workspace's past-edit
// lock. `todayKey` is the REQUESTING CLIENT's own local "today" (yyyy-mm-dd, from the
// x-client-date header set in route.ts) rather than the server's clock — the app already
// treats created_at as the user's naive local wall-clock time everywhere else (see
// shared/utils/date.ts), so "today" must mean the same thing here or the boundary would be
// off by hours for users outside the server's timezone. `createdAtValues` may include the
// row's existing date (for update/delete) and/or the new date being written (for
// create/update) — if any of them falls before todayKey while the lock is on, this throws.
async function assertPastEditAllowed(app, todayKey, ...createdAtValues) {
    if (!todayKey) return;
    const locked = await isPastEditLockEnabled(app);
    if (!locked) return;
    const isPast = (createdAt) => {
        const key = createdAtDateKey(createdAt);
        return key.length === 10 && key < todayKey;
    };
    if (createdAtValues.some(isPast)) {
        throw new Error('Editing transactions dated before today is locked for this workspace. Ask an admin or the owner to turn it off first.');
    }
}

// The largest refId sentinel for a not-yet-created row — mirrors NEW_ROW_REF_ID in
// reconciliation.ts. Never a member of any frozen locked-transaction-ids set, so on the
// boundary's own day it correctly resolves to "not a member" (a brand-new row is always
// appended after every existing same-day row).
const RECONCILIATION_NEW_ROW_REF_ID = Number.MAX_SAFE_INTEGER;

// Server-side port of isReconciledMember (reconciliation.ts) — day-granularity comparison
// against a frozen anchor date, falling back to the frozen locked-transaction-ids set only
// to break a same-day tie. Kept intentionally tiny so it's easy to keep the two in sync; if
// that classification logic ever changes, mirror the change here too.
function isReconciledMemberServer(createdAt, refId, boundary) {
    if (!boundary) return false;
    const rowDay = createdAtDateKey(createdAt);
    if (rowDay !== boundary.anchorDate) return rowDay < boundary.anchorDate;
    return boundary.lockedTransactionIds.has(refId);
}

async function getActiveReconciliationBoundaries(schema) {
    const { rows } = await query(
        `SELECT id, account_id AS "accountId", anchor_date AS "anchorDate", locked_transaction_ids AS "lockedTransactionIds", balance
         FROM ${schema}.reconciliations ORDER BY id ASC`,
    );
    const byAccount = new Map();
    for (const rec of rows) {
        // Newest (highest id) reconciliation per account wins, same rule as buildLockBoundaries.
        byAccount.set(rec.accountId, {
            id: rec.id,
            anchorDate: createdAtDateKey(rec.anchorDate),
            lockedTransactionIds: new Set(rec.lockedTransactionIds || []),
            balance: rec.balance,
        });
    }
    return byAccount;
}

// The fields a reconciled balance is computed from — the server-side mirror of what
// computeTransactionSideNetChange consumes. An allowlist on purpose: a new field that feeds
// the balance math but is missing here would silently widen the same-day-retime exemption
// below, so the two must be kept in step. Both arguments are normalized to the values the
// UPDATE actually writes, so they are directly comparable.
function reconciliationBalanceFields(row) {
    return [
        row.accountFromId,
        row.accountToId,
        row.currencyId,
        row.amount,
        row.type,
        row.exchangeRateFrom,
        row.commissionFrom,
        row.exchangeRateTo,
        row.commissionTo,
        Boolean(row.exchangeRateFromReversed),
        Boolean(row.exchangeRateToReversed),
        row.charges,
        row.chargesCurrencyId,
        row.chargesPayer,
        row.chargesExchangeRate,
        row.charges2,
        row.charges2CurrencyId,
        row.chargesPayer2,
        row.charges2ExchangeRate,
        row.exchangeActualAmount,
    ];
}

// True when an update does nothing but move a row WITHIN its own calendar day — which is
// exactly what a ledger drag does (onLedgerRowDrop reflows a day's rows to evenly spaced
// timestamps to make the new order durable).
//
// Such a write cannot touch a reconciliation. Membership is frozen by calendar DAY, with the
// frozen locked-transaction-ids set breaking same-day ties (isReconciledMemberServer), and a
// same-day reflow changes neither. The reconciled balance is the sum over that unchanged set,
// and reordering rows inside it does not change a sum. The client's precise guard knows this
// and stays silent, so it sends no override — while the coarse position-only check below
// rejected the write anyway, and the drag visibly snapped back to where it started. Hence the
// exemption. Any write that also EDITS the row still has to answer to the check: every
// balance-affecting field must be identical for this to return true.
function isSameDayRetime(existingRow, txn) {
    if (!existingRow) return false;
    if (createdAtDateKey(existingRow.createdAt) !== createdAtDateKey(txn.createdAt)) return false;
    const existingFields = reconciliationBalanceFields(existingRow);
    const incomingFields = reconciliationBalanceFields({
        accountFromId: txn.accountFromId || null,
        accountToId: txn.accountToId || null,
        currencyId: txn.currencyId,
        amount: txn.amount || 0,
        type: txn.type || 'exchange',
        exchangeRateFrom: txn.exchangeRateFrom != null ? txn.exchangeRateFrom : 1,
        commissionFrom: txn.commissionFrom || 0,
        exchangeRateTo: txn.exchangeRateTo != null ? txn.exchangeRateTo : 1,
        commissionTo: txn.commissionTo || 0,
        exchangeRateFromReversed: txn.exchangeRateFromReversed,
        exchangeRateToReversed: txn.exchangeRateToReversed,
        charges: txn.charges || 0,
        chargesCurrencyId: txn.chargesCurrencyId || null,
        chargesPayer: txn.chargesPayer || '',
        chargesExchangeRate: txn.chargesExchangeRate != null ? txn.chargesExchangeRate : 1,
        charges2: txn.charges2 || 0,
        charges2CurrencyId: txn.charges2CurrencyId || null,
        chargesPayer2: txn.chargesPayer2 || '',
        charges2ExchangeRate: txn.charges2ExchangeRate != null ? txn.charges2ExchangeRate : 1,
        // COALESCEd in the UPDATE: `undefined` means "leave as it is", so it cannot differ.
        exchangeActualAmount: txn.exchangeActualAmount === undefined ? existingRow.exchangeActualAmount : txn.exchangeActualAmount,
    });
    return existingFields.every((value, index) => value === incomingFields[index]);
}

// Server-side backstop for the reconciliation lock. This is deliberately a coarser,
// POSITION-only check — not the full balance-delta math the client's confirm dialog uses —
// so it stays small and low-risk as a pure backstop: it requires the caller to already have
// shown/confirmed that dialog (acknowledgeReconciliationOverride: true) for ANY write that
// touches a transaction sitting at or before an active reconciliation boundary, regardless
// of whether that specific write actually moves the reconciled number. The client's guard
// remains the precise, non-annoying check for normal use (see useReconciliationLocks.ts);
// this only exists to catch a write path that skipped it — a bug, not the expected path —
// which is exactly the gap that let onSaveAllTransactions/onWriteOffBalance silently write
// through reconciled history with no check at all before this rebuild.
async function assertReconciliationNotViolated(app, rows, override) {
    if (override) return;
    const relevantRows = rows.filter((row) => !row.isArchived);
    if (relevantRows.length === 0) return;
    const { schema } = await getSchemaInfo(app);
    const boundaries = await getActiveReconciliationBoundaries(schema);
    if (boundaries.size === 0) return;
    for (const row of relevantRows) {
        for (const accountId of [row.accountFromId, row.accountToId]) {
            if (accountId == null) continue;
            const boundary = boundaries.get(accountId);
            if (boundary && isReconciledMemberServer(row.createdAt, row.refId, boundary)) {
                throw new Error('This change affects a transaction at or before a reconciled balance and was not confirmed. Please refresh the page and try again.');
            }
        }
    }
}

// Upserts the shared settings. When `settings` is provided the version bumps so
// clients know to re-apply. `sharedEnabled` toggles sharing on/off (no bump).
async function saveWorkspaceSettings(app, payload) {
    const { schema } = await getSchemaInfo(app);
    const hasEnabled = typeof payload?.sharedEnabled === 'boolean';
    const hasSettings = payload?.settings && typeof payload.settings === 'object';

    const result = await query(
        `INSERT INTO ${schema}.workspace_settings (id, shared_enabled, settings, version, updated_at)
         VALUES (1, $1, $2, $3, NOW())
         ON CONFLICT (id) DO UPDATE SET
             shared_enabled = CASE WHEN $4 THEN EXCLUDED.shared_enabled ELSE ${schema}.workspace_settings.shared_enabled END,
             settings = CASE WHEN $5 THEN EXCLUDED.settings ELSE ${schema}.workspace_settings.settings END,
             version = CASE WHEN $5 THEN ${schema}.workspace_settings.version + 1 ELSE ${schema}.workspace_settings.version END,
             updated_at = NOW()
         RETURNING shared_enabled AS "sharedEnabled", settings, version`,
        [
            hasEnabled ? payload.sharedEnabled : false,
            hasSettings ? JSON.stringify(payload.settings) : '{}',
            hasSettings ? 1 : 0,
            hasEnabled,
            hasSettings,
        ],
    );
    const row = result.rows[0];
    return {
        sharedEnabled: Boolean(row.sharedEnabled),
        settings: row.settings && typeof row.settings === 'object' ? row.settings : {},
        version: Number(row.version) || 0,
    };
}

// This user's own persisted table-layout settings for this workspace (empty map if never saved).
async function getUserTableSettings(app, userId) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(
        `SELECT settings FROM ${schema}.user_table_settings WHERE user_id = $1`,
        [userId],
    );
    const row = result.rows[0];
    return row && row.settings && typeof row.settings === 'object' ? row.settings : {};
}

// Upserts this user's own table-layout settings snapshot.
async function saveUserTableSettings(app, userId, settings) {
    const { schema } = await getSchemaInfo(app);
    const safeSettings = settings && typeof settings === 'object' ? settings : {};
    await query(
        `INSERT INTO ${schema}.user_table_settings (user_id, settings, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()`,
        [userId, JSON.stringify(safeSettings)],
    );
    return { ok: true };
}

// ---- Sticky notes ---------------------------------------------------------------------------
//
// Workspace-wide free-text reminders (Transactions + Home pages). Any non-viewer may create,
// edit or delete any note — they are a shared scratch pad, not records anyone owns. Last write
// wins: two people typing into the same note at once is not worth a merge story.

const STICKY_NOTE_COLORS = ['yellow', 'pink', 'blue', 'green', 'purple'];
const STICKY_NOTE_MAX_LENGTH = 2000;
// A runaway client (or a held-down "add" button) shouldn't be able to fill the board without end.
const STICKY_NOTE_LIMIT = 50;

const STICKY_NOTE_SELECT = `id, content, color, created_by AS "createdBy", updated_by AS "updatedBy",
    created_at AS "createdAt", updated_at AS "updatedAt"`;

function normalizeStickyNoteColor(color) {
    return STICKY_NOTE_COLORS.includes(color) ? color : 'yellow';
}

function normalizeStickyNoteContent(content) {
    return typeof content === 'string' ? content.slice(0, STICKY_NOTE_MAX_LENGTH) : '';
}

async function listStickyNotes(app) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(`SELECT ${STICKY_NOTE_SELECT} FROM ${schema}.sticky_notes ORDER BY id ASC`);
    return result.rows;
}

async function createStickyNote(app, { content, color } = {}) {
    const { schema } = await getSchemaInfo(app);
    const count = await query(`SELECT COUNT(*)::int AS n FROM ${schema}.sticky_notes`);
    if ((count.rows[0]?.n ?? 0) >= STICKY_NOTE_LIMIT) {
        throw new Error(`A workspace can hold at most ${STICKY_NOTE_LIMIT} sticky notes. Delete one to add another.`);
    }
    const userId = app?.userId || null;
    const result = await query(
        `INSERT INTO ${schema}.sticky_notes (content, color, created_by, updated_by)
         VALUES ($1, $2, $3, $3)
         RETURNING ${STICKY_NOTE_SELECT}`,
        [normalizeStickyNoteContent(content), normalizeStickyNoteColor(color), userId],
    );
    return result.rows[0];
}

// Only the fields present in the payload change, so a color pick never clobbers text that
// another member saved in the meantime (and vice versa).
async function updateStickyNote(app, { id, content, color }) {
    const { schema } = await getSchemaInfo(app);
    const result = await query(
        `UPDATE ${schema}.sticky_notes
         SET content = COALESCE($2, content),
             color = COALESCE($3, color),
             updated_by = $4,
             updated_at = NOW()
         WHERE id = $1
         RETURNING ${STICKY_NOTE_SELECT}`,
        [
            id,
            content === undefined ? null : normalizeStickyNoteContent(content),
            color === undefined ? null : normalizeStickyNoteColor(color),
            app?.userId || null,
        ],
    );
    if (!result.rows[0]) throw new Error('This sticky note no longer exists — someone may have deleted it.');
    return result.rows[0];
}

async function deleteStickyNote(app, { id }) {
    const { schema } = await getSchemaInfo(app);
    await query(`DELETE FROM ${schema}.sticky_notes WHERE id = $1`, [id]);
    return { ok: true };
}

module.exports = {
    listStickyNotes,
    createStickyNote,
    updateStickyNote,
    deleteStickyNote,
    getDbInfo,
    setDbDirectory,
    countWorkspaceTransactions,
    getWorkspaceStats,
    listOrganizations,
    createOrganization,
    updateOrganization,
    deleteOrganization,
    listClients,
    createClient,
    updateClient,
    deleteClient,
    deleteAllClients,
    listAllClientAccounts,
    listClientAccounts,
    createClientAccount,
    listSystemClients,
    getTreasuryLedgerData,
    ensureTreasuryAndCashboxes,
    ensureSystemAccount,
    updateClientAccountStartingBalance,
    updateClientAccountNote,
    updateClientAccountDormant,
    updateClientAccountsDormant,
    updateClientAccount,
    deleteClientAccount,
    moveAccountTransactions,
    listCurrencies,
    createCurrency,
    updateCurrency,
    deleteCurrency,
    deleteAllCurrencies,
    reseedCurrencies,
    enableCurrency,
    disableCurrency,
    setMainCurrency,
    listTransactions,
    createTransaction,
    updateTransaction,
    setTransactionArchiveHidden,
    setTransactionPdfHidden,
    setLedgerPositions,
    deleteTransaction,
    listTransactionHistory,
    deleteTransactionsBulk,
    deleteAllTransactions,
    listTrash,
    restoreTrash,
    purgeTrash,
    purgeExpiredTrash,
    listReconciliations,
    createReconciliation,
    updateReconciliation,
    deleteReconciliation,
    listIgnoredAnomalies,
    createIgnoredAnomaly,
    deleteIgnoredAnomaly,
    listHarvestRates,
    saveHarvestRate,
    listWriteOffMargins,
    saveWriteOffMargin,
    exportWorkspaceData,
    importWorkspaceData,
    bulkImportTransactions,
    getWorkspaceSettings,
    saveWorkspaceSettings,
    saveWorkspacePastEditLock,
    saveTreasuryEnabled,
    savePdfRowHidingEnabled,
    saveReviewEngineSettings,
    getUserTableSettings,
    saveUserTableSettings,
};