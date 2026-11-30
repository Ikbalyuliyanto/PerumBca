-- Rincian belanja per pengeluaran
CREATE TABLE "PengeluaranRincian" (
    "id" SERIAL NOT NULL,
    "pengeluaranId" INTEGER NOT NULL,
    "nama" TEXT NOT NULL,
    "nominal" INTEGER NOT NULL,
    "urutan" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "PengeluaranRincian_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PengeluaranRincian_pengeluaranId_idx" ON "PengeluaranRincian"("pengeluaranId");
ALTER TABLE "PengeluaranRincian" ADD CONSTRAINT "PengeluaranRincian_pengeluaranId_fkey" FOREIGN KEY ("pengeluaranId") REFERENCES "Pengeluaran"("id") ON DELETE CASCADE ON UPDATE CASCADE;
