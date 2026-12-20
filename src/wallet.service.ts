import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from './generated/prisma/client.js';
import { PrismaService } from './prisma.service.js';
import {
  computeAccountBalance,
  computeMonthlyStats,
  normalizeIdempotencyKey,
  parsePositiveAmount,
  toMoneyNumber,
} from './wallet.logic.js';
import {
  AccountType,
  DepositInput,
  MonthlyStatsType,
  TransactionStatus,
  TransactionType,
  TransferInput,
  UserType,
  WithdrawInput,
} from './wallet.types.js';

interface LockedAccount {
  id: number;
  userId: number;
  currency: string;
}

interface TransactionRow {
  id: number;
  accountFromId: number | null;
  accountToId: number | null;
  amount: Prisma.Decimal;
  status: string;
  parentId: number | null;
  createdAt: Date;
  idempotencyKey: string | null;
}

interface ExpectedMutation {
  accountFromId: number | null;
  accountToId: number | null;
  amount: Prisma.Decimal;
}

@Injectable()
export class WalletService {
  constructor(private readonly prisma: PrismaService) {}

  async getUser(name: string): Promise<UserType> {
    const user = await this.prisma.user.findUnique({
      where: { name },
      relationLoadStrategy: 'join',
      include: {
        accounts: {
          orderBy: { id: 'asc' },
          include: {
            incoming: {
              include: { children: { select: { id: true } } },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            },
            outgoing: {
              include: { children: { select: { id: true } } },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            },
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException(`User "${name}" not found`);
    }

    const allTransactions = new Map<
      number,
      (typeof user.accounts)[number]['incoming'][number]
    >();

    const accounts: AccountType[] = user.accounts.map((account) => {
      const accountTransactions = new Map<
        number,
        (typeof account.incoming)[number]
      >();
      for (const tx of account.incoming) {
        accountTransactions.set(tx.id, tx);
        allTransactions.set(tx.id, tx);
      }
      for (const tx of account.outgoing) {
        accountTransactions.set(tx.id, tx);
        allTransactions.set(tx.id, tx);
      }

      const orderedTransactions = Array.from(accountTransactions.values()).sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id,
      );

      const { balance, available } = computeAccountBalance(
        account.id,
        orderedTransactions,
      );

      return {
        id: account.id,
        userId: account.userId,
        currency: account.currency.trim(),
        balance: toMoneyNumber(balance),
        available: toMoneyNumber(available),
        transactions: orderedTransactions.map((tx) =>
          this.toTransactionType(tx),
        ),
      };
    });

    const monthlyStats = computeMonthlyStats(
      user.id,
      user.accounts.map((account) => ({
        id: account.id,
        userId: account.userId,
        currency: account.currency,
      })),
      Array.from(allTransactions.values()),
    ).map<MonthlyStatsType>((stats) => ({
      month: stats.month,
      currency: stats.currency,
      income: toMoneyNumber(stats.income),
      expense: toMoneyNumber(stats.expense),
      count: stats.count,
    }));

    return {
      id: user.id,
      name: user.name,
      accounts,
      monthlyStats,
    };
  }

  async deposit(input: DepositInput): Promise<TransactionType> {
    const amount = parsePositiveAmount(input.amount);
    const key = normalizeIdempotencyKey(input.idempotencyKey);
    const expected: ExpectedMutation = {
      accountFromId: null,
      accountToId: input.accountId,
      amount,
    };

    try {
      return await this.prisma.$transaction(async (tx) => {
        const locked = await this.lockAccounts(tx, [input.accountId]);
        this.requireAccount(locked, input.accountId);

        const existing = await this.findByKey(tx, key);
        if (existing) {
          return this.assertIdempotentMatch(existing, expected);
        }

        const created = await tx.transaction.create({
          data: {
            accountToId: input.accountId,
            amount,
            status: TransactionStatus.COMPLETED,
            idempotencyKey: key,
          },
        });

        return this.toTransactionType(created);
      });
    } catch (error) {
      return this.rethrowOrResolveIdempotencyRace(error, key, expected);
    }
  }

  async withdraw(input: WithdrawInput): Promise<TransactionType> {
    const amount = parsePositiveAmount(input.amount);
    const key = normalizeIdempotencyKey(input.idempotencyKey);
    const expected: ExpectedMutation = {
      accountFromId: input.accountId,
      accountToId: null,
      amount,
    };

    try {
      return await this.prisma.$transaction(async (tx) => {
        const locked = await this.lockAccounts(tx, [input.accountId]);
        this.requireAccount(locked, input.accountId);

        const existing = await this.findByKey(tx, key);
        if (existing) {
          return this.assertIdempotentMatch(existing, expected);
        }

        const { available } = await this.getAccountBalance(tx, input.accountId);
        if (available.lt(amount)) {
          throw new BadRequestException('Insufficient available funds');
        }

        const created = await tx.transaction.create({
          data: {
            accountFromId: input.accountId,
            amount,
            status: TransactionStatus.COMPLETED,
            idempotencyKey: key,
          },
        });

        return this.toTransactionType(created);
      });
    } catch (error) {
      return this.rethrowOrResolveIdempotencyRace(error, key, expected);
    }
  }

  async transfer(input: TransferInput): Promise<TransactionType> {
    if (input.fromAccountId === input.toAccountId) {
      throw new BadRequestException('Source and target accounts must differ');
    }

    const amount = parsePositiveAmount(input.amount);
    const key = normalizeIdempotencyKey(input.idempotencyKey);
    const expected: ExpectedMutation = {
      accountFromId: input.fromAccountId,
      accountToId: input.toAccountId,
      amount,
    };

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Locking both account rows in ascending id order gives every transfer
        // the same lock order, preventing deadlocks when opposite transfers
        // run concurrently.
        const locked = await this.lockAccounts(tx, [
          input.fromAccountId,
          input.toAccountId,
        ]);
        const from = this.requireAccount(locked, input.fromAccountId);
        const to = this.requireAccount(locked, input.toAccountId);

        const existing = await this.findByKey(tx, key);
        if (existing) {
          return this.assertIdempotentMatch(existing, expected);
        }

        if (from.currency.trim() !== to.currency.trim()) {
          throw new BadRequestException(
            'Transfers between accounts with different currencies are not supported',
          );
        }

        const { available } = await this.getAccountBalance(tx, from.id);
        if (available.lt(amount)) {
          throw new BadRequestException('Insufficient available funds');
        }

        const created = await tx.transaction.create({
          data: {
            accountFromId: from.id,
            accountToId: to.id,
            amount,
            status: TransactionStatus.COMPLETED,
            idempotencyKey: key,
          },
        });

        return this.toTransactionType(created);
      });
    } catch (error) {
      return this.rethrowOrResolveIdempotencyRace(error, key, expected);
    }
  }

  /**
   * Locks account rows for the duration of the transaction. Must be called
   * before reading balances so concurrent mutations on every replica are
   * serialized per account.
   */
  private async lockAccounts(
    tx: Prisma.TransactionClient,
    accountIds: number[],
  ): Promise<LockedAccount[]> {
    const ids = Array.from(new Set(accountIds)).sort((a, b) => a - b);
    const rows = await tx.$queryRaw<LockedAccount[]>`
      SELECT id, user_id AS "userId", currency
      FROM accounts
      WHERE id IN (${Prisma.join(ids)})
      ORDER BY id
      FOR UPDATE
    `;
    return rows;
  }

  private requireAccount(
    rows: LockedAccount[],
    accountId: number,
  ): LockedAccount {
    const account = rows.find((row) => row.id === accountId);
    if (!account) {
      throw new NotFoundException(`Account ${accountId} not found`);
    }
    return account;
  }

  private async getAccountBalance(
    tx: Prisma.TransactionClient,
    accountId: number,
  ) {
    const transactions = await tx.transaction.findMany({
      where: {
        OR: [{ accountFromId: accountId }, { accountToId: accountId }],
      },
      include: { children: { select: { id: true } } },
    });
    return computeAccountBalance(accountId, transactions);
  }

  private async findByKey(
    tx: Prisma.TransactionClient,
    key: string | null,
  ): Promise<TransactionRow | null> {
    if (!key) {
      return null;
    }
    return tx.transaction.findUnique({ where: { idempotencyKey: key } });
  }

  private assertIdempotentMatch(
    existing: TransactionRow,
    expected: ExpectedMutation,
  ): TransactionType {
    const matches =
      existing.accountFromId === expected.accountFromId &&
      existing.accountToId === expected.accountToId &&
      existing.amount.equals(expected.amount);

    if (!matches) {
      throw new ConflictException(
        'Idempotency key was already used with different parameters',
      );
    }

    return this.toTransactionType(existing);
  }

  private async rethrowOrResolveIdempotencyRace(
    error: unknown,
    key: string | null,
    expected: ExpectedMutation,
  ): Promise<TransactionType> {
    if (key && this.isUniqueViolation(error)) {
      const existing = await this.prisma.transaction.findUnique({
        where: { idempotencyKey: key },
      });
      if (existing) {
        return this.assertIdempotentMatch(existing, expected);
      }
    }
    throw error;
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'P2002'
    );
  }

  private toTransactionType(tx: TransactionRow): TransactionType {
    return {
      id: tx.id,
      amount: toMoneyNumber(tx.amount),
      status: tx.status as TransactionStatus,
      accountFromId: tx.accountFromId,
      accountToId: tx.accountToId,
      parentId: tx.parentId,
      createdAt: tx.createdAt,
      idempotencyKey: tx.idempotencyKey,
    };
  }
}
