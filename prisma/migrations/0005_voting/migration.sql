-- CreateTable
CREATE TABLE "Voting" (
    "id" SERIAL NOT NULL,
    "judul" TEXT NOT NULL,
    "keterangan" TEXT,
    "selesai" TIMESTAMP(3) NOT NULL,
    "wajib" BOOLEAN NOT NULL DEFAULT true,
    "rahasia" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'DIBUKA',
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Voting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VotingOpsi" (
    "id" SERIAL NOT NULL,
    "votingId" INTEGER NOT NULL,
    "nama" TEXT NOT NULL,
    "urutan" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "VotingOpsi_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VotingSuara" (
    "id" SERIAL NOT NULL,
    "votingId" INTEGER NOT NULL,
    "opsiId" INTEGER NOT NULL,
    "rumahId" INTEGER NOT NULL,
    "dicatatOlehId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VotingSuara_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VotingSuara_votingId_rumahId_key" ON "VotingSuara"("votingId", "rumahId");

-- AddForeignKey
ALTER TABLE "VotingOpsi" ADD CONSTRAINT "VotingOpsi_votingId_fkey" FOREIGN KEY ("votingId") REFERENCES "Voting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VotingSuara" ADD CONSTRAINT "VotingSuara_votingId_fkey" FOREIGN KEY ("votingId") REFERENCES "Voting"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VotingSuara" ADD CONSTRAINT "VotingSuara_opsiId_fkey" FOREIGN KEY ("opsiId") REFERENCES "VotingOpsi"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VotingSuara" ADD CONSTRAINT "VotingSuara_rumahId_fkey" FOREIGN KEY ("rumahId") REFERENCES "Rumah"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

