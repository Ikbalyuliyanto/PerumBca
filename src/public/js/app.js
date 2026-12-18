// Skrip kecil tanpa inline JS (CSP ketat).
(function () {
  // Jendela tanya/pesan milik aplikasi (pengganti confirm & alert bawaan browser).
  // <dialog> selalu di lapisan teratas, jadi aman dipakai dari dalam modal Bootstrap.
  function jendela(o) {
    return new Promise(function (selesai) {
      var d = document.createElement('dialog');
      d.className = 'dialog-app';
      d.setAttribute('aria-labelledby', 'dialog-judul');
      var buat = function (tag, kelas, teks) { var el = document.createElement(tag); el.className = kelas; if (teks) el.textContent = teks; return el; };
      var ikon = buat('div', 'dialog-ikon bg-' + o.warna + '-subtle text-' + o.warna + '-emphasis');
      ikon.appendChild(buat('i', 'ti ' + o.ikon));
      var judul = buat('h5', 'mb-1', o.judul); judul.id = 'dialog-judul';
      d.appendChild(ikon); d.appendChild(judul);
      if (o.isi) d.appendChild(buat('p', 'text-secondary mb-0 text-break', o.isi));
      var bar = buat('div', 'dialog-tombol');
      var tutup = function (v) { d.close(); d.remove(); selesai(v); };
      if (o.batal) { var b = buat('button', 'btn btn-white', o.batal); b.type = 'button'; b.onclick = function () { tutup(false); }; bar.appendChild(b); }
      var y = buat('button', 'btn btn-' + (o.warna === 'danger' ? 'danger' : 'primary'), o.ya); y.type = 'button'; y.onclick = function () { tutup(true); }; bar.appendChild(y);
      d.appendChild(bar);
      d.addEventListener('cancel', function (e) { e.preventDefault(); tutup(false); }); // tombol Esc
      d.addEventListener('mousedown', function (e) { if (e.target === d) tutup(false); }); // klik di luar
      document.body.appendChild(d);
      d.showModal();
      // Tindakan berbahaya: fokus awal di "Kembali", supaya Enter tidak langsung menjalankannya.
      (o.warna === 'danger' && o.batal ? bar.firstChild : y).focus();
    });
  }
  window.beriTahu = function (pesan) { return jendela({ judul: 'Perhatian', isi: pesan, ya: 'Mengerti', warna: 'warning', ikon: 'ti-alert-triangle' }); };
  window.tanya = function (pesan, labelYa) {
    var t = pesan.indexOf('?'), awal = t > 0 && !/[.!] /.test(pesan.slice(0, t));
    var bahaya = /hapus|batalkan|putuskan|diganti|diedit|tidak bisa dipakai|tutup/i.test(pesan);
    return jendela({
      judul: awal ? pesan.slice(0, t + 1) : 'Lanjutkan?',
      isi: awal ? pesan.slice(t + 1).trim() : pesan.replace(/ *Lanjut(kan)?\?$/, ''),
      ya: labelYa || 'Ya, lanjutkan', batal: 'Kembali', warna: bahaya ? 'danger' : 'success', ikon: bahaya ? 'ti-alert-triangle' : 'ti-circle-check',
    });
  };

  // Konfirmasi sebelum submit: <form data-confirm="pesan">
  var disetujui = null;
  document.addEventListener('submit', function (e) {
    var form = e.target, msg = form.getAttribute('data-confirm');
    if (!msg || e.defaultPrevented) return;
    if (disetujui === form) { disetujui = null; return; }
    e.preventDefault();
    var tombol = e.submitter, label = tombol ? tombol.textContent.trim().replace(/\s+/g, ' ') : '';
    window.tanya(msg, label.length > 3 && label.length <= 32 ? label : '').then(function (ya) {
      if (!ya) return;
      disetujui = form;
      form.requestSubmit(tombol && tombol.isConnected ? tombol : undefined); // tombol ikut terkirim (name/value)
      disetujui = null;
    });
  });

  // Format input uang: <input data-money>
  document.querySelectorAll('input[data-money]').forEach(function (el) {
    el.addEventListener('input', function () {
      var d = el.value.replace(/\D/g, '');
      el.value = d ? Number(d).toLocaleString('id-ID') : '';
    });
  });

  // Pilih rumah → muat ulang halaman dengan ?rumah=
  var sel = document.querySelector('select[data-reload-param]');
  if (sel) sel.addEventListener('change', function () {
    var u = new URL(window.location.href);
    u.searchParams.set(sel.getAttribute('data-reload-param'), sel.value);
    window.location.href = u.toString();
  });

  // Mode alokasi manual
  document.querySelectorAll('input[name="mode"]').forEach(function (r) {
    r.addEventListener('change', function () {
      var box = document.getElementById('alok-manual');
      if (box) box.classList.toggle('d-none', r.value !== 'manual' || !r.checked);
    });
  });

  // Pilih semua checkbox: <input type=checkbox data-check-all="name">
  document.querySelectorAll('[data-check-all]').forEach(function (c) {
    c.addEventListener('change', function () {
      document.querySelectorAll('input[name="' + c.getAttribute('data-check-all') + '"]').forEach(function (x) { x.checked = c.checked; });
    });
  });

  // Salin teks: <button data-copy="teks">
  document.querySelectorAll('[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () {
      var teks = b.getAttribute('data-copy'), ok = function () { var i = b.querySelector('i'); if (i && !b.textContent.trim()) i.className = 'ti ti-check text-success'; else b.textContent = 'Tersalin'; };
      if (navigator.clipboard && window.isSecureContext) { navigator.clipboard.writeText(teks).then(ok); return; }
      var t = document.createElement('textarea'); t.value = teks; t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.appendChild(t); t.select();
      if (document.execCommand('copy')) ok(); else beriTahu('Salin link ini: ' + teks);
      t.remove();
    });
  });

  // Komponen kebijakan: tambah baris
  var addRow = document.getElementById('add-komponen');
  if (addRow) addRow.addEventListener('click', function () {
    var tpl = document.getElementById('komponen-tpl');
    document.getElementById('komponen-body').appendChild(tpl.content.cloneNode(true));
    var body = document.getElementById('komponen-body');
    var rows = body.querySelectorAll('tr');
    var cb = rows[rows.length - 1].querySelector('input[name="aktif"]');
    if (cb && cb.value === 'NEW') cb.value = String(rows.length - 1);
    rows[rows.length - 1].querySelectorAll('input[data-money]').forEach(function (el) { el.addEventListener('input', function () { var d = el.value.replace(/\D/g, ''); el.value = d ? Number(d).toLocaleString('id-ID') : ''; }); });
  });
  // Kode komponen → nilai checkbox aktif ikut kode
  document.addEventListener('input', function (e) {
    if (e.target.name === 'k_kode') {
      var row = e.target.closest('tr');
      var cb = row && row.querySelector('input[name="k_aktif"]');
      if (cb) cb.value = e.target.value.trim().toUpperCase();
    }
  });

  // Midtrans Snap
  var payBtn = document.getElementById('pay-midtrans');
  if (payBtn) payBtn.addEventListener('click', function () {
    payBtn.disabled = true;
    var body = new URLSearchParams({ _csrf: payBtn.dataset.csrf });
    fetch(payBtn.dataset.url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' }, body: body })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j.error) throw new Error(j.error);
        var s = document.createElement('script');
        s.src = j.snapJs; s.setAttribute('data-client-key', j.clientKey);
        s.onload = function () {
          window.snap.pay(j.token, {
            onSuccess: function () { window.location.href = '/r/selesai'; },
            onPending: function () { window.location.href = '/r/selesai'; },
            onClose: function () { payBtn.disabled = false; },
            onError: function () { beriTahu('Pembayaran gagal.'); payBtn.disabled = false; },
          });
        };
        document.body.appendChild(s);
      })
      .catch(function (e) { beriTahu(e.message); payBtn.disabled = false; });
  });
})();

// Sidebar mobile
(function () {
  document.querySelectorAll('[data-toggle-sidebar]').forEach(function (b) {
    b.addEventListener('click', function () { document.body.classList.toggle('sidebar-open'); });
  });
})();

// Halaman centang iuran: hitung total & tombol centang baris/kolom/semua
(function () {
  var form = document.getElementById('pay-form');
  if (!form) return;
  var boxes = form.querySelectorAll('input[name="p"]');
  var out = document.getElementById('pay-total');
  var cnt = document.getElementById('pay-count');
  var btn = document.getElementById('pay-submit');
  function hitung() {
    var t = 0, n = 0;
    boxes.forEach(function (b) { if (b.checked) { t += Number(b.dataset.nominal || 0); n++; } });
    out.textContent = 'Rp' + t.toLocaleString('id-ID');
    cnt.textContent = n + ' iuran dipilih';
    btn.disabled = n === 0;
  }
  function toggle(sel) {
    var list = form.querySelectorAll(sel);
    var allOn = Array.prototype.every.call(list, function (b) { return b.checked; });
    list.forEach(function (b) { b.checked = !allOn; });
    hitung();
  }
  form.addEventListener('change', hitung);
  form.querySelectorAll('[data-row]').forEach(function (b) { b.addEventListener('click', function () { toggle('input[data-periode="' + b.dataset.row + '"]'); }); });
  form.querySelectorAll('[data-col]').forEach(function (b) { b.addEventListener('click', function () { toggle('input[data-kode="' + b.dataset.col + '"]'); }); });
  var all = document.getElementById('pay-all');
  if (all) all.addEventListener('click', function () { toggle('input[name="p"]'); });
  hitung();
})();

// Tooltip & popover Bootstrap
(function () {
  if (!window.bootstrap) return;
  document.querySelectorAll('[data-bs-toggle="tooltip"]').forEach(function (el) { new bootstrap.Tooltip(el); });
  document.querySelectorAll('[data-bs-toggle="popover"]').forEach(function (el) { new bootstrap.Popover(el); });
})();

// Pop-up detail iuran per rumah (halaman Bayar): centang lalu bayar semua / sebagian.
(function () {
  var modalEl = document.getElementById("detail-modal");
  if (!modalEl || !window.bootstrap) return;
  var modal = new bootstrap.Modal(modalEl);
  var form = document.getElementById("dm-form");
  var bisa = form.getAttribute("data-bisa") === "1";
  var periode = form.getAttribute("data-periode");
  var all = document.getElementById("dm-all");
  var STATUS = { LUNAS: ["success", "Sudah dibayar", "ti-circle-check"], SEBAGIAN: ["warning", "Baru sebagian, ini sisanya", "ti-alert-triangle"], BELUM: ["danger", "Belum dibayar", "ti-circle-x"], BEBAS: ["secondary", "Tidak wajib", "ti-minus"] };
  var rp = function (n) { return "Rp" + Number(n || 0).toLocaleString("id-ID"); };
  function boxes() { return form.querySelectorAll("input[name=p]"); }
  function hitung() {
    var t = 0, n = 0, on = 0;
    boxes().forEach(function (c) { n++; if (c.checked) { on++; t += Number(c.getAttribute("data-nominal")); } });
    document.getElementById("dm-total").textContent = rp(t);
    document.getElementById("dm-submit").disabled = on === 0;
    all.checked = n > 0 && on === n; all.indeterminate = on > 0 && on < n;
  }
  all.addEventListener("change", function () { boxes().forEach(function (c) { c.checked = all.checked; }); hitung(); });
  form.addEventListener("change", function (e) { if (e.target.name === "p") hitung(); });
  document.querySelectorAll("[data-detail]").forEach(function (b) {
    b.addEventListener("click", function () {
      var d = JSON.parse(b.getAttribute("data-detail"));
      form.action = b.getAttribute("data-action");
      document.getElementById("dm-title").textContent = d.nama || "Belum ada nama penghuni";
      document.getElementById("dm-blok").textContent = d.kode;
      var ul = document.getElementById("dm-list"); ul.innerHTML = "";
      var bayarable = 0;
      d.items.forEach(function (it, i) {
        var st = STATUS[it.st] || STATUS.BELUM;
        var pilih = bisa && (it.st === "BELUM" || it.st === "SEBAGIAN");
        var li = document.createElement("li");
        li.className = "list-group-item p-0";
        var lab = document.createElement(pilih ? "label" : "div");
        lab.className = "dm-baris" + (pilih ? " dm-pilih" : "");
        var kiri;
        if (pilih) {
          kiri = document.createElement("input");
          kiri.type = "checkbox"; kiri.className = "form-check-input m-0"; kiri.name = "p"; kiri.checked = true;
          kiri.value = periode + "|" + it.kode; kiri.setAttribute("data-nominal", it.nominal);
          bayarable++;
        } else {
          kiri = document.createElement("i");
          kiri.className = "ti " + st[2] + " text-" + st[0];
        }
        var txt = document.createElement("div");
        txt.className = "flex-grow-1";
        txt.innerHTML = "<div class=\"fw-semibold\"></div><div class=\"small\"></div>";
        txt.children[0].textContent = it.nama;
        txt.children[1].textContent = st[1];
        txt.children[1].classList.add("text-" + st[0]);
        var nom = document.createElement("div");
        nom.className = "money fw-semibold" + (it.st === "BEBAS" ? " text-secondary" : "");
        nom.textContent = it.st === "BEBAS" ? "—" : rp(it.nominal);
        lab.appendChild(kiri); lab.appendChild(txt); lab.appendChild(nom);
        li.appendChild(lab); ul.appendChild(li);
      });
      document.getElementById("dm-foot").classList.toggle("d-none", !bayarable);
      document.getElementById("dm-petunjuk").classList.toggle("d-none", !bayarable);
      if (bayarable) hitung();
      modal.show();
    });
  });
})();

// Status rumah: pindah ke "Ada penghuni" = centang semua iuran (boleh dihilangkan sebagian).
(function () {
  var sel = document.querySelector("[data-kondisi]");
  if (!sel) return;
  sel.addEventListener("change", function () {
    if (sel.value === "AKTIF") document.querySelectorAll("[data-kw]").forEach(function (b) { b.checked = true; });
  });
})();

// Halaman WhatsApp: pantau koneksi & tampilkan QR; pilihan penerima pesan.
(function () {
  var card = document.getElementById('wa-card');
  if (card) {
    var img = document.querySelector('#wa-qr img');
    var last = card.getAttribute('data-state');
    var tick = function () {
      fetch('/admin/wa/status.json', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (s) {
        document.getElementById('wa-info').textContent = s.info;
        document.getElementById('wa-qr').classList.toggle('d-none', !s.qr);
        document.getElementById('wa-icon').classList.toggle('d-none', !!s.qr);
        if (s.qr && img.getAttribute('src') !== s.qr) img.setAttribute('src', s.qr);
        document.getElementById('wa-on').classList.toggle('d-none', s.state !== 'OFF');
        document.getElementById('wa-off').classList.toggle('d-none', s.state === 'OFF');
        if (s.state !== last && (s.state === 'OPEN' || s.state === 'OFF')) { location.reload(); return; }
        last = s.state;
      }).catch(function () {}).then(function () { if (last !== 'OPEN' && last !== 'OFF') setTimeout(tick, 2500); });
    };
    if (last !== 'OPEN' && last !== 'OFF') tick();
  }
  var tgt = document.querySelector('[data-wa-target]');
  if (tgt) {
    var sync = function () {
      document.querySelectorAll('[data-wa-for]').forEach(function (el) {
        var on = el.getAttribute('data-wa-for') === tgt.value;
        el.classList.toggle('d-none', !on);
        el.querySelectorAll('select').forEach(function (s) { s.disabled = !on; });
      });
    };
    tgt.addEventListener('change', sync); sync();
  }
})();

// Halaman ronda pribadi: pop-up tukar jadwal; daftar orang mengikuti malam yang dipilih.
(function () {
  var modalEl = document.getElementById('tukar-modal');
  if (!modalEl || !window.bootstrap) return;
  var modal = new bootstrap.Modal(modalEl);
  var shift = document.getElementById('tk-shift');
  var orang = document.getElementById('tk-orang');
  var sync = function () {
    Array.prototype.forEach.call(orang.options, function (o) {
      var s = o.getAttribute('data-shift');
      o.hidden = s !== null && s !== shift.value;
      o.disabled = o.hidden;
    });
    if (orang.selectedOptions[0] && orang.selectedOptions[0].disabled) orang.value = '';
  };
  shift.addEventListener('change', sync);
  document.querySelectorAll('[data-tukar]').forEach(function (b) {
    b.addEventListener('click', function () {
      document.getElementById('tk-dari').value = b.getAttribute('data-tukar');
      document.getElementById('tk-label').textContent = b.getAttribute('data-tukar-label');
      var jd = b.getAttribute('data-jadwal'), first = null;
      Array.prototype.forEach.call(shift.options, function (o) { var ok = o.getAttribute('data-jadwal') === jd; o.hidden = !ok; o.disabled = !ok; if (ok && !first) first = o; });
      if (first) shift.value = first.value;
      sync(); modal.show();
    });
  });
})();

// Tombol cetak
document.querySelectorAll('[data-print]').forEach(function (b) { b.addEventListener('click', function () { window.print(); }); });

// Jenis iuran: hapus baris & nomori ulang centang "aktif" sesuai urutan baris saat kirim.
(function () {
  var form = document.getElementById('jenis-form');
  if (!form) return;
  var body = document.getElementById('komponen-body');
  form.addEventListener('click', function (e) {
    var b = e.target.closest('[data-hapus-komponen]');
    if (!b) return;
    if (body.querySelectorAll('tr').length <= 1) { beriTahu('Minimal harus ada satu jenis iuran.'); return; }
    var nama = (b.closest('tr').querySelector('input[name="nama"]') || {}).value || 'jenis iuran ini';
    tanya('Hapus "' + nama + '"? Berlaku setelah klik Simpan. Tagihan lama tidak berubah.', 'Hapus').then(function (ya) { if (ya) b.closest('tr').remove(); });
  });
  form.addEventListener('submit', function () {
    body.querySelectorAll('tr').forEach(function (tr, i) { var cb = tr.querySelector('input[name="aktif"]'); if (cb) cb.value = String(i); });
  }, true);
})();

// Rincian pengeluaran (form ajukan & tambahan): tambah/hapus baris + total otomatis
document.querySelectorAll('form[data-rincian-form]').forEach(function (form) {
  var box = form.querySelector('[data-rincian-rows]');
  var totalEl = form.querySelector('[data-rincian-total]');
  function angka(v) { return Number(String(v || '').replace(/\D/g, '')) || 0; }
  function hitung() {
    var t = 0;
    box.querySelectorAll('input[name="r_nominal"]').forEach(function (el) { t += angka(el.value); });
    totalEl.textContent = 'Rp' + t.toLocaleString('id-ID');
  }
  function pasang(row) {
    var m = row.querySelector('input[name="r_nominal"]');
    m.addEventListener('input', function () { var d = m.value.replace(/\D/g, ''); m.value = d ? Number(d).toLocaleString('id-ID') : ''; hitung(); });
  }
  box.addEventListener('click', function (e) {
    var b = e.target.closest('[data-hapus-rincian]');
    if (!b) return;
    var row = b.closest('.rincian-row');
    if (box.querySelectorAll('.rincian-row').length > 1) row.remove(); else row.querySelectorAll('input').forEach(function (i) { i.value = ''; });
    hitung();
  });
  form.querySelector('[data-tambah-rincian]').addEventListener('click', function () {
    var row = box.querySelector('.rincian-row').cloneNode(true);
    row.querySelectorAll('input').forEach(function (i) { i.value = ''; i.placeholder = i.name === 'r_nama' ? 'Nama barang / keperluan' : '0'; });
    box.appendChild(row);
    pasang(row);
    row.querySelector('input').focus();
  });
  box.querySelectorAll('.rincian-row').forEach(pasang);
  form.addEventListener('submit', function (e) {
    var ok = Array.prototype.some.call(box.querySelectorAll('.rincian-row'), function (r) { return r.querySelector('[name="r_nama"]').value.trim() && angka(r.querySelector('[name="r_nominal"]').value) > 0; });
    if (!ok) { e.preventDefault(); beriTahu('Isi minimal satu rincian (nama dan nominal).'); }
  });
});

// Buka lagi jendela detail sesuai alamat (#detail-12), mis. setelah menambah rincian.
(function () {
  var m = /^#detail-\d+$/.test(location.hash) && document.querySelector(location.hash + '[data-buka-hash]');
  if (m && window.bootstrap) bootstrap.Modal.getOrCreateInstance(m).show();
})();

// Hak akses jabatan: aksi ikut mati bila menunya dimatikan, menu ikut menyala bila aksinya dicentang.
document.querySelectorAll('[data-menu-izin]').forEach(function (tr) {
  var buka = tr.querySelector('[data-buka]'), aksi = tr.querySelectorAll('[data-aksi]');
  tr.addEventListener('change', function (e) {
    if (e.target === buka) { if (!buka.checked) aksi.forEach(function (a) { a.checked = false; }); }
    else if (e.target.checked) buka.checked = true;
  });
});

// Cetak selalu memakai tema terang; tema pilihan dikembalikan setelahnya.
(function () {
  var el = document.documentElement, lama = null;
  window.addEventListener('beforeprint', function () { if (lama === null) { lama = el.getAttribute('data-bs-theme') || 'light'; el.setAttribute('data-bs-theme', 'light'); } });
  window.addEventListener('afterprint', function () { if (lama !== null) { el.setAttribute('data-bs-theme', lama); lama = null; } });
})();

// Voting: tambah pilihan & catatkan suara warga.
(function () {
  var t = document.querySelector('[data-tambah-opsi]');
  if (t) t.addEventListener('click', function () {
    var l = document.querySelector('[data-opsi-list]'), i = l.lastElementChild.cloneNode();
    i.value = ''; i.placeholder = 'Pilihan ' + (l.children.length + 1); l.appendChild(i); i.focus();
  });
  var m = document.getElementById('m-catat');
  if (m) document.querySelectorAll('[data-catat]').forEach(function (b) {
    b.addEventListener('click', function () {
      m.querySelector('form').reset();
      m.querySelector('[name=rumahId]').value = b.getAttribute('data-catat');
      m.querySelector('[data-catat-nama]').textContent = b.getAttribute('data-nama');
      bootstrap.Modal.getOrCreateInstance(m).show();
    });
  });
})();
document.querySelectorAll('[data-auto-submit]').forEach(function (el) { el.addEventListener('change', function () { el.form.submit(); }); });
