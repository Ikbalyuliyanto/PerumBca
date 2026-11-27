-- CreateTable
CREATE TABLE "RondaAnggota" (
    "id" SERIAL NOT NULL,
    "nama" TEXT NOT NULL,
    "rumahId" INTEGER,
    "noWa" TEXT,
    "penasihat" BOOLEAN NOT NULL DEFAULT false,
    "aktif" BOOLEAN NOT NULL DEFAULT true,
    "tokenVersi" INTEGER NOT NULL DEFAULT 1,
    "catatan" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RondaAnggota_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RondaJadwal" (
    "id" SERIAL NOT NULL,
    "nama" TEXT NOT NULL,
    "mulai" DATE NOT NULL,
    "selesai" DATE NOT NULL,
    "hari" INTEGER NOT NULL,
    "jumlahRegu" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "terkunciAt" TIMESTAMP(3),

    CONSTRAINT "RondaJadwal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RondaRegu" (
    "id" SERIAL NOT NULL,
    "jadwalId" INTEGER NOT NULL,
    "nomor" INTEGER NOT NULL,

    CONSTRAINT "RondaRegu_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RondaReguAnggota" (
    "id" SERIAL NOT NULL,
    "reguId" INTEGER NOT NULL,
    "anggotaId" INTEGER NOT NULL,
    "peran" TEXT NOT NULL,
    "urutan" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "RondaReguAnggota_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RondaShift" (
    "id" SERIAL NOT NULL,
    "jadwalId" INTEGER NOT NULL,
    "reguId" INTEGER NOT NULL,
    "tanggal" DATE NOT NULL,

    CONSTRAINT "RondaShift_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RondaTugas" (
    "id" SERIAL NOT NULL,
    "shiftId" INTEGER NOT NULL,
    "anggotaId" INTEGER NOT NULL,
    "asalAnggotaId" INTEGER,

    CONSTRAINT "RondaTugas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RondaTukar" (
    "id" SERIAL NOT NULL,
    "dariTugasId" INTEGER NOT NULL,
    "keShiftId" INTEGER NOT NULL,
    "keAnggotaId" INTEGER,
    "pemintaId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'MENUNGGU',
    "diterimaOlehId" INTEGER,
    "catatan" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "selesaiAt" TIMESTAMP(3),

    CONSTRAINT "RondaTukar_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RondaRegu_jadwalId_nomor_key" ON "RondaRegu"("jadwalId", "nomor");

-- CreateIndex
CREATE UNIQUE INDEX "RondaReguAnggota_reguId_anggotaId_key" ON "RondaReguAnggota"("reguId", "anggotaId");

-- CreateIndex
CREATE UNIQUE INDEX "RondaShift_jadwalId_tanggal_key" ON "RondaShift"("jadwalId", "tanggal");

-- CreateIndex
CREATE UNIQUE INDEX "RondaTugas_shiftId_anggotaId_key" ON "RondaTugas"("shiftId", "anggotaId");

-- CreateIndex
CREATE INDEX "RondaTukar_status_idx" ON "RondaTukar"("status");

-- AddForeignKey
ALTER TABLE "RondaAnggota" ADD CONSTRAINT "RondaAnggota_rumahId_fkey" FOREIGN KEY ("rumahId") REFERENCES "Rumah"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RondaRegu" ADD CONSTRAINT "RondaRegu_jadwalId_fkey" FOREIGN KEY ("jadwalId") REFERENCES "RondaJadwal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RondaReguAnggota" ADD CONSTRAINT "RondaReguAnggota_reguId_fkey" FOREIGN KEY ("reguId") REFERENCES "RondaRegu"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RondaReguAnggota" ADD CONSTRAINT "RondaReguAnggota_anggotaId_fkey" FOREIGN KEY ("anggotaId") REFERENCES "RondaAnggota"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RondaShift" ADD CONSTRAINT "RondaShift_jadwalId_fkey" FOREIGN KEY ("jadwalId") REFERENCES "RondaJadwal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RondaShift" ADD CONSTRAINT "RondaShift_reguId_fkey" FOREIGN KEY ("reguId") REFERENCES "RondaRegu"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RondaTugas" ADD CONSTRAINT "RondaTugas_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "RondaShift"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RondaTugas" ADD CONSTRAINT "RondaTugas_anggotaId_fkey" FOREIGN KEY ("anggotaId") REFERENCES "RondaAnggota"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RondaTukar" ADD CONSTRAINT "RondaTukar_dariTugasId_fkey" FOREIGN KEY ("dariTugasId") REFERENCES "RondaTugas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RondaTukar" ADD CONSTRAINT "RondaTukar_keShiftId_fkey" FOREIGN KEY ("keShiftId") REFERENCES "RondaShift"("id") ON DELETE CASCADE ON UPDATE CASCADE;

