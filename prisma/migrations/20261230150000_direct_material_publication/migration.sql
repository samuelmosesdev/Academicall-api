-- New uploads publish directly. Existing withheld content and historical columns stay intact.
ALTER TABLE "documents" ALTER COLUMN "status" SET DEFAULT 'approved';
