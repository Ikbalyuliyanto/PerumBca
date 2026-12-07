'use strict';
// Satu-satunya daftar menu admin: dipakai sidebar, menu HP, halaman Jabatan, dan pengalihan setelah login.
// `izin` = izin membuka menu; `aksi` = izin tambahan di dalam menu itu. '*super' = khusus Super Admin.
const MENU = [
  { grup: 'Menu', izin: 'dashboard.lihat', href: '/admin', ikon: 'ti-layout-dashboard', nama: 'Dashboard' },
  { grup: 'Menu', izin: 'pembayaran.input', href: '/admin/bayar', ikon: 'ti-cash', nama: 'Bayar Iuran', ket: 'Termasuk mencatat pembayaran' },
  { grup: 'Menu', izin: 'rumah.lihat', href: '/admin/rumah', ikon: 'ti-users', nama: 'Data Warga', aksi: [['rumah.kelola', 'Ubah penghuni, status & tagihan rumah']] },
  { grup: 'Menu', izin: 'kebijakan.lihat', href: '/admin/jenis-iuran', ikon: 'ti-tags', nama: 'Jenis Iuran', aksi: [['kebijakan.kelola', 'Tambah, ubah & hapus iuran dan dana']] },
  { grup: 'Menu', izin: 'ronda.lihat', href: '/admin/ronda', ikon: 'ti-calendar-event', nama: 'Jadwal Ronda', aksi: [['ronda.kelola', 'Buat & atur jadwal']] },
  { grup: 'Keuangan', izin: 'pengeluaran.lihat', href: '/admin/pengeluaran', ikon: 'ti-wallet', nama: 'Pengeluaran', aksi: [['pengeluaran.ajukan', 'Ajukan'], ['pengeluaran.setujui', 'Setujui / tolak'], ['pengeluaran.bayar', 'Tandai sudah dibayar']] },
  { grup: 'Keuangan', izin: 'ledger.lihat', href: '/admin/ledger', ikon: 'ti-notebook', nama: 'Buku Kas', aksi: [['ledger.saldo_awal', 'Catat uang, deposit awal & pindah dana']] },
  { grup: 'Keuangan', izin: 'laporan.lihat', href: '/admin/laporan', ikon: 'ti-chart-bar', nama: 'Laporan' },
  { grup: 'Lainnya', izin: 'pembayaran.lihat', href: '/admin/pembayaran', ikon: 'ti-receipt', nama: 'Riwayat Bayar', aksi: [['pembayaran.verifikasi', 'Terima / tolak bukti transfer'], ['pembayaran.koreksi', 'Batalkan pembayaran']] },
  { grup: 'Lainnya', izin: 'tagihan.lihat', href: '/admin/tagihan', ikon: 'ti-file-invoice', nama: 'Tagihan', aksi: [['tagihan.generate', 'Buat tagihan bulanan']] },
  { grup: 'Lainnya', izin: 'pengajuan.putuskan', href: '/admin/pengajuan', ikon: 'ti-inbox', nama: 'Pengajuan Warga', ket: 'Termasuk menyetujui / menolak' },
  { grup: 'Lainnya', izin: 'impor.kelola', href: '/admin/impor', ikon: 'ti-upload', nama: 'Impor & Verifikasi', ket: 'Termasuk mengimpor data' },
  { grup: 'Lainnya', izin: 'wa.kelola', href: '/admin/wa', ikon: 'ti-brand-whatsapp', nama: 'WhatsApp', ket: 'Termasuk mengirim pesan' },
  { grup: 'Lainnya', izin: 'akunwarga.kelola', href: '/admin/akun-warga', ikon: 'ti-key', nama: 'Akun Warga', ket: 'Termasuk membuat & reset akun warga' },
  { grup: 'Lainnya', izin: 'user.kelola', href: '/admin/users', ikon: 'ti-user-cog', nama: 'Akun', ket: 'Termasuk menentukan jabatan, sebatas izin miliknya sendiri' },
  { grup: 'Lainnya', izin: '*super', href: '/admin/roles', ikon: 'ti-shield-lock', nama: 'Jabatan & Hak Akses' },
  { grup: 'Lainnya', izin: 'pengaturan.kelola', href: '/admin/pengaturan', ikon: 'ti-settings', nama: 'Pengaturan', ket: 'Termasuk mengubah pengaturan (ekspor & impor tetap khusus Super Admin)' },
  { grup: 'Lainnya', izin: 'audit.lihat', href: '/admin/audit', ikon: 'ti-history', nama: 'Audit Log' },
];

/** Menu yang boleh dilihat user ini. */
const menuUntuk = (user) => (user ? MENU.filter((m) => user.isSuperAdmin || (m.izin !== '*super' && user.perms.has(m.izin))) : []);

/** Bersihkan pilihan izin: aksi tanpa menunya dibuang, izin tak dikenal dibuang. */
function rapikanIzin(pilih) {
  const p = new Set(pilih), out = [];
  for (const m of MENU) {
    if (m.izin === '*super' || !p.has(m.izin)) continue;
    out.push(m.izin, ...(m.aksi || []).map(([k]) => k).filter((k) => p.has(k)));
  }
  return out;
}
module.exports = { MENU, menuUntuk, rapikanIzin };
