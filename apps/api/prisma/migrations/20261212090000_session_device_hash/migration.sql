-- B13: the shared-device fraud signal needs to know which accounts a device has
-- signed in to. Only the SHA-256 of the client's `X-Device-Id` is kept, never the
-- value the client sent.
ALTER TABLE "Session" ADD COLUMN "deviceHash" TEXT;

CREATE INDEX "Session_deviceHash_createdAt_idx" ON "Session" ("deviceHash", "createdAt");
