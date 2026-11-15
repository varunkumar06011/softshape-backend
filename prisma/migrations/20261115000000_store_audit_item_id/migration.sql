-- Store Stock: remember which item a "Count matched" audit line is about, so an
-- item that has been physically counted can't be deleted. Older lines keep NULL.
ALTER TABLE "store_audit" ADD COLUMN IF NOT EXISTS "itemId" TEXT;
