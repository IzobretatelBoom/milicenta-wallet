import { BadRequestException } from '@nestjs/common';
import { Prisma } from './generated/prisma/client.js';

/** Pure wallet rules: money parsing, balance/available and monthly stats. */

/**
 * Upper bound chosen so that converting a 2-decimal amount to a JS number for
 * GraphQL stays exact (cents remain below Number.MAX_SAFE_INTEGER).
 */
export const MAX_AMOUNT = new Prisma.Decimal('9999999999999.99');

/**
 * Validates an incoming GraphQL Float amount and converts it to an exact
 * decimal accepted by PostgreSQL NUMERIC(18, 2).
 */
export function parsePositiveAmount(value: number): Prisma.Decimal {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BadRequestException('amount must be a finite number');
  }

  let amount: Prisma.Decimal;
  try {
    amount = new Prisma.Decimal(value);
  } catch {
    throw new BadRequestException('amount is not a valid decimal number');
  }

  if (amount.lte(0)) {
    throw new BadRequestException('amount must be greater than 0');
  }

  if (amount.decimalPlaces() > 2) {
    throw new BadRequestException('amount must have at most 2 decimal places');
  }

  if (amount.gt(MAX_AMOUNT)) {
    throw new BadRequestException('amount is too large');
  }

  return amount.toDecimalPlaces(2);
}

/** Converts an exact decimal amount to a 2-decimal JSON/GraphQL number. */
export function toMoneyNumber(value: Prisma.Decimal): number {
  return Number(value.toFixed(2));
}

/** Normalises an optional idempotency key, rejecting blank/overlong values. */
export function normalizeIdempotencyKey(
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  const key = value.trim();
  if (key.length === 0) {
    throw new BadRequestException('idempotencyKey must not be empty');
  }
  if (key.length > 200) {
    throw new BadRequestException(
      'idempotencyKey must be at most 200 characters',
    );
  }

  return key;
}

export interface LedgerAccount {
  id: number;
  userId: number;
  currency: string;
}

export interface LedgerTransaction {
  id: number;
  accountFromId: number | null;
  accountToId: number | null;
  amount: Prisma.Decimal;
  status: 'HELD' | 'COMPLETED' | 'FAILED';
  parentId: number | null;
  createdAt: Date;
  children?: Array<{ id: number }>;
}

export interface AccountBalance {
  balance: Prisma.Decimal;
  available: Prisma.Decimal;
}

export interface MonthlyStatsValue {
  month: string;
  currency: string;
  income: Prisma.Decimal;
  expense: Prisma.Decimal;
  count: number;
}

/**
 * Ledger-derived account balance and available funds.
 *
 * balance   = completed incoming - completed outgoing
 * available = balance - active outgoing holds
 *
 * A HELD transaction is "active" while it has no child transaction. Once a
 * hold is resolved by a child (COMPLETED or FAILED), the hold no longer
 * reserves funds; a COMPLETED child is then counted in balance. Incoming
 * holds do not increase available until they are completed.
 */
export function computeAccountBalance(
  accountId: number,
  transactions: LedgerTransaction[],
): AccountBalance {
  let balance = new Prisma.Decimal(0);
  let activeOutgoingHolds = new Prisma.Decimal(0);

  for (const tx of transactions) {
    const outgoing =
      tx.accountFromId === accountId && tx.accountToId !== accountId;
    const incoming =
      tx.accountToId === accountId && tx.accountFromId !== accountId;

    if (tx.status === 'COMPLETED') {
      if (incoming) {
        balance = balance.add(tx.amount);
      } else if (outgoing) {
        balance = balance.sub(tx.amount);
      }
      continue;
    }

    if (tx.status === 'HELD' && outgoing) {
      const hasChild = (tx.children?.length ?? 0) > 0;
      if (!hasChild) {
        activeOutgoingHolds = activeOutgoingHolds.add(tx.amount);
      }
    }
  }

  return {
    balance,
    available: balance.sub(activeOutgoingHolds),
  };
}

/**
 * Monthly cash-flow statistics for a user, split by currency.
 *
 * Only COMPLETED transactions are included. Transfers between two accounts
 * owned by the same user are ignored (they do not change the user's money).
 * Every other completed transaction is counted by its direction in the UTC
 * month when it was posted: money coming into the user's account is income,
 * money leaving it is expense. Refunds and chargebacks are therefore treated
 * as ordinary flows in the month they occur; they are not netted against the
 * original transaction (we have no requirement to produce an accounting P&L).
 *
 * Amounts in different currencies are never added together: the result has a
 * separate row per (month, currency).
 */
export function computeMonthlyStats(
  userId: number,
  accounts: LedgerAccount[],
  transactions: LedgerTransaction[],
): MonthlyStatsValue[] {
  const accountsById = new Map(
    accounts.map((account) => [account.id, account]),
  );
  const uniqueTransactions = new Map<number, LedgerTransaction>();
  for (const tx of transactions) {
    uniqueTransactions.set(tx.id, tx);
  }

  const buckets = new Map<
    string,
    {
      month: string;
      currency: string;
      income: Prisma.Decimal;
      expense: Prisma.Decimal;
      count: number;
    }
  >();

  for (const tx of uniqueTransactions.values()) {
    if (tx.status !== 'COMPLETED') {
      continue;
    }

    const fromAccount =
      tx.accountFromId === null
        ? undefined
        : accountsById.get(tx.accountFromId);
    const toAccount =
      tx.accountToId === null ? undefined : accountsById.get(tx.accountToId);

    // Both legs are owned by this user: an internal transfer is not income or
    // expense for the user. (Transactions are loaded only for the user's own
    // accounts, so "both defined" already means both belong to the user.)
    if (fromAccount && toAccount) {
      continue;
    }

    let direction: 'income' | 'expense';
    let currency: string;

    if (toAccount && toAccount.userId === userId) {
      direction = 'income';
      currency = toAccount.currency.trim();
    } else if (fromAccount && fromAccount.userId === userId) {
      direction = 'expense';
      currency = fromAccount.currency.trim();
    } else {
      continue;
    }

    const month = `${tx.createdAt.getUTCFullYear()}-${String(
      tx.createdAt.getUTCMonth() + 1,
    ).padStart(2, '0')}`;
    const key = `${month}|${currency}`;

    const bucket = buckets.get(key) ?? {
      month,
      currency,
      income: new Prisma.Decimal(0),
      expense: new Prisma.Decimal(0),
      count: 0,
    };

    if (direction === 'income') {
      bucket.income = bucket.income.add(tx.amount);
    } else {
      bucket.expense = bucket.expense.add(tx.amount);
    }
    bucket.count += 1;
    buckets.set(key, bucket);
  }

  return Array.from(buckets.values()).sort((a, b) => {
    const byMonth = a.month.localeCompare(b.month);
    return byMonth !== 0 ? byMonth : a.currency.localeCompare(b.currency);
  });
}
