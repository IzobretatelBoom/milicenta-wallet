-- Harden the template schema:
-- * exact decimal money instead of float;
-- * database defaults and uniqueness/idempotency constraints;
-- * indexes for account/transaction lookups;
-- * advance identity sequences after the seed migration inserted explicit ids.

-- AlterTable
ALTER TABLE "transactions"
  ALTER COLUMN "amount" TYPE DECIMAL(18, 2) USING "amount"::NUMERIC(18, 2),
  ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "idempotency_key" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "users_name_key" ON "users"("name");

-- CreateIndex
CREATE INDEX "accounts_user_id_idx" ON "accounts"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "transactions_idempotency_key_key" ON "transactions"("idempotency_key");

-- CreateIndex
CREATE INDEX "transactions_account_from_idx" ON "transactions"("account_from");

-- CreateIndex
CREATE INDEX "transactions_account_to_idx" ON "transactions"("account_to");

-- CreateIndex
CREATE INDEX "transactions_parent_id_idx" ON "transactions"("parent_id");

-- CreateIndex
CREATE INDEX "transactions_created_at_idx" ON "transactions"("created_at");

-- Advance sequences after explicit ids from the seed migration.
SELECT setval(
  pg_get_serial_sequence('users', 'id'),
  COALESCE((SELECT MAX("id") FROM "users"), 1),
  (SELECT COUNT(*) > 0 FROM "users")
);

SELECT setval(
  pg_get_serial_sequence('accounts', 'id'),
  COALESCE((SELECT MAX("id") FROM "accounts"), 1),
  (SELECT COUNT(*) > 0 FROM "accounts")
);

SELECT setval(
  pg_get_serial_sequence('transactions', 'id'),
  COALESCE((SELECT MAX("id") FROM "transactions"), 1),
  (SELECT COUNT(*) > 0 FROM "transactions")
);
