import { describe, expect, it } from 'vitest';
import { Prisma } from '../src/generated/prisma/client.js';
import {
  computeAccountBalance,
  computeMonthlyStats,
  normalizeIdempotencyKey,
  parsePositiveAmount,
  toMoneyNumber,
  type LedgerAccount,
  type LedgerTransaction,
} from '../src/wallet.logic.js';

const d = (value: string) => new Prisma.Decimal(value);

function tx(
  overrides: Partial<LedgerTransaction> &
    Pick<LedgerTransaction, 'id' | 'amount' | 'status'>,
): LedgerTransaction {
  return {
    accountFromId: null,
    accountToId: null,
    parentId: null,
    createdAt: new Date('2026-01-15T12:00:00.000Z'),
    ...overrides,
  };
}

describe('computeAccountBalance', () => {
  it('counts only COMPLETED incoming and outgoing transactions', () => {
    const result = computeAccountBalance(101, [
      tx({
        id: 1,
        accountFromId: 701,
        accountToId: 101,
        amount: d('2500.10'),
        status: 'COMPLETED',
      }),
      tx({
        id: 2,
        accountFromId: 101,
        accountToId: 801,
        amount: d('45.67'),
        status: 'COMPLETED',
      }),
      tx({
        id: 3,
        accountFromId: 101,
        accountToId: 201,
        amount: d('150.00'),
        status: 'FAILED',
      }),
    ]);
    expect(result.balance.toFixed(2)).toBe('2454.43');
    expect(result.available.toFixed(2)).toBe('2454.43');
  });

  it('reserves only active outgoing holds in available funds', () => {
    const result = computeAccountBalance(101, [
      tx({
        id: 1,
        accountFromId: null,
        accountToId: 101,
        amount: d('100.00'),
        status: 'COMPLETED',
      }),
      tx({
        id: 2,
        accountFromId: 101,
        accountToId: 801,
        amount: d('30.00'),
        status: 'HELD',
      }),
      tx({
        id: 3,
        accountFromId: 101,
        accountToId: 801,
        amount: d('20.00'),
        status: 'HELD',
        children: [{ id: 4 }],
      }),
      tx({
        id: 4,
        accountFromId: 101,
        accountToId: 801,
        amount: d('20.00'),
        status: 'COMPLETED',
        parentId: 3,
      }),
      tx({
        id: 5,
        accountFromId: null,
        accountToId: 101,
        amount: d('500.00'),
        status: 'HELD',
      }),
    ]);
    expect(result.balance.toFixed(2)).toBe('80.00');
    expect(result.available.toFixed(2)).toBe('50.00');
  });

  it('ignores resolved holds and failed children', () => {
    const result = computeAccountBalance(301, [
      tx({
        id: 1,
        accountFromId: null,
        accountToId: 301,
        amount: d('1250.00'),
        status: 'COMPLETED',
      }),
      tx({
        id: 2,
        accountFromId: 301,
        accountToId: 801,
        amount: d('120.00'),
        status: 'HELD',
        children: [{ id: 3 }],
      }),
      tx({
        id: 3,
        accountFromId: 301,
        accountToId: 801,
        amount: d('120.00'),
        status: 'COMPLETED',
        parentId: 2,
      }),
      tx({
        id: 4,
        accountFromId: 301,
        accountToId: 801,
        amount: d('25.00'),
        status: 'HELD',
        children: [{ id: 5 }],
      }),
      tx({
        id: 5,
        accountFromId: 301,
        accountToId: 801,
        amount: d('25.00'),
        status: 'FAILED',
        parentId: 4,
      }),
    ]);
    expect(result.balance.toFixed(2)).toBe('1130.00');
    expect(result.available.toFixed(2)).toBe('1130.00');
  });
});

describe('computeMonthlyStats', () => {
  const aliceAccounts: LedgerAccount[] = [
    { id: 101, userId: 1, currency: 'USD' },
    { id: 102, userId: 1, currency: 'USD' },
    { id: 103, userId: 1, currency: 'EUR' },
  ];

  it('excludes internal transfers and splits stats by currency', () => {
    const stats = computeMonthlyStats(1, aliceAccounts, [
      // external income in USD
      tx({
        id: 1,
        accountFromId: 701,
        accountToId: 101,
        amount: d('100.00'),
        status: 'COMPLETED',
        createdAt: new Date('2026-01-15T10:00:00Z'),
      }),
      // own-account USD transfer: must not be income/expense
      tx({
        id: 2,
        accountFromId: 101,
        accountToId: 102,
        amount: d('40.00'),
        status: 'COMPLETED',
        createdAt: new Date('2026-01-16T10:00:00Z'),
      }),
      // EUR external expense stays in EUR bucket
      tx({
        id: 3,
        accountFromId: 103,
        accountToId: 802,
        amount: d('10.00'),
        status: 'COMPLETED',
        createdAt: new Date('2026-01-17T10:00:00Z'),
      }),
      // failed transaction is ignored
      tx({
        id: 4,
        accountFromId: 101,
        accountToId: 801,
        amount: d('5.00'),
        status: 'FAILED',
        createdAt: new Date('2026-01-18T10:00:00Z'),
      }),
    ]);

    expect(
      stats.map((s) => ({
        month: s.month,
        currency: s.currency,
        income: s.income.toFixed(2),
        expense: s.expense.toFixed(2),
        count: s.count,
      })),
    ).toEqual([
      {
        month: '2026-01',
        currency: 'EUR',
        income: '0.00',
        expense: '10.00',
        count: 1,
      },
      {
        month: '2026-01',
        currency: 'USD',
        income: '100.00',
        expense: '0.00',
        count: 1,
      },
    ]);
  });

  it('cuts months in UTC, including timestamps with non-UTC offsets', () => {
    const stats = computeMonthlyStats(1, aliceAccounts, [
      // 2026-03-01 01:00+03:00 is still February in UTC
      tx({
        id: 1,
        accountFromId: 801,
        accountToId: 101,
        amount: d('100.00'),
        status: 'COMPLETED',
        createdAt: new Date('2026-03-01T01:00:00+03:00'),
      }),
      // 2026-01-31 23:30-05:00 is already February in UTC
      tx({
        id: 2,
        accountFromId: 101,
        accountToId: 801,
        amount: d('12.34'),
        status: 'COMPLETED',
        createdAt: new Date('2026-01-31T23:30:00-05:00'),
      }),
    ]);
    expect(
      stats.map((s) => `${s.month}:${s.income.toFixed(2)}:${s.expense.toFixed(2)}`),
    ).toEqual(['2026-02:100.00:12.34']);
  });

  it('counts refunds by their own direction in the month posted', () => {
    const stats = computeMonthlyStats(1, aliceAccounts, [
      tx({
        id: 1,
        accountFromId: 101,
        accountToId: 801,
        amount: d('199.99'),
        status: 'COMPLETED',
        createdAt: new Date('2026-01-20T10:00:00Z'),
      }),
      tx({
        id: 2,
        accountFromId: 801,
        accountToId: 101,
        amount: d('50.00'),
        status: 'COMPLETED',
        parentId: 1,
        createdAt: new Date('2026-01-25T10:00:00Z'),
      }),
    ]);
    expect(
      stats.map(
        (s) => `${s.month}:${s.income.toFixed(2)}:${s.expense.toFixed(2)}:${s.count}`,
      ),
    ).toEqual(['2026-01:50.00:199.99:2']);
  });
});

describe('money helpers', () => {
  it('parses positive amounts with at most 2 decimal places', () => {
    const amount = parsePositiveAmount(10.5);
    expect(amount.toFixed(2)).toBe('10.50');
    expect(toMoneyNumber(amount)).toBe(10.5);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.234, 1e20])(
    'rejects invalid amount %s',
    (value) => {
      expect(() => parsePositiveAmount(value)).toThrow();
    },
  );

  it('normalises optional idempotency keys', () => {
    expect(normalizeIdempotencyKey(undefined)).toBeNull();
    expect(normalizeIdempotencyKey('  key-1  ')).toBe('key-1');
    expect(() => normalizeIdempotencyKey('   ')).toThrow();
    expect(() => normalizeIdempotencyKey('x'.repeat(201))).toThrow();
  });
});
