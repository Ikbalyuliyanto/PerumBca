ALTER TABLE "Pengeluaran" ADD COLUMN "indukId" INTEGER;
CREATE INDEX "Pengeluaran_indukId_idx" ON "Pengeluaran"("indukId");
ALTER TABLE "Pengeluaran" ADD CONSTRAINT "Pengeluaran_indukId_fkey" FOREIGN KEY ("indukId") REFERENCES "Pengeluaran"("id") ON DELETE SET NULL ON UPDATE CASCADE;
