-- Drop the DAILY spending-limit period.
--
-- The platform offers weekly and monthly caps only; a per-day ceiling is not something
-- users can set any more. Postgres cannot remove a value from an enum in place, so the
-- type is rebuilt and the column cast across.
--
-- Any daily limit a user had set is deleted. Their weekly and monthly caps are untouched,
-- and a deleted row only widens what that user may spend, never narrows it.

DELETE FROM "SpendingLimit" WHERE "period" = 'DAILY';

ALTER TYPE "LimitPeriod" RENAME TO "LimitPeriod_old";

CREATE TYPE "LimitPeriod" AS ENUM ('WEEKLY', 'MONTHLY');

ALTER TABLE "SpendingLimit"
    ALTER COLUMN "period" TYPE "LimitPeriod" USING ("period"::text::"LimitPeriod");

DROP TYPE "LimitPeriod_old";
