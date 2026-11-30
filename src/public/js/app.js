// Skrip kecil tanpa inline JS (CSP ketat).
(function () {
  // Konfirmasi sebelum submit: <form data-confirm="pesan">
  document.addEventListener('submit', function (e) {
    var msg = e.target.getAttribute('data-confirm');
    if (msg && !window.confirm(msg)) e.preventDefault();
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
      navigator.clipboard.writeText(b.getAttribute('data-copy')).then(function () { b.textContent = 'Tersalin'; });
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
            onError: function () { alert('Pembayaran gagal.'); payBtn.disabled = false; },
          });
        };
        document.body.appendChild(s);
      })
      .catch(function (e) { alert(e.message); payBtn.disabled = false; });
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
  var BADGE = { LUNAS: ["success", "Lunas"], SEBAGIAN: ["warning", "Sebagian"], BELUM: ["danger", "Belum"], BEBAS: ["secondary", "Tidak wajib"] };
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
      document.getElementById("dm-title").textContent = "Rumah " + d.kode;
      document.getElementById("dm-sub").textContent = d.nama || "";
      var ul = document.getElementById("dm-list"); ul.innerHTML = "";
      var bayarable = 0;
      d.items.forEach(function (it, i) {
        var st = BADGE[it.st] || BADGE.BELUM;
        var kurang = it.st === "BELUM" || it.st === "SEBAGIAN";
        var li = document.createElement("li");
        li.className = "list-group-item d-flex justify-content-between align-items-center gap-3 px-4";
        var lab = document.createElement("label");
        lab.className = "d-flex align-items-center gap-3 mb-0 flex-grow-1" + (kurang && bisa ? "" : " opacity-75");
        if (kurang && bisa) {
          var c = document.createElement("input");
          c.type = "checkbox"; c.className = "form-check-input m-0"; c.name = "p"; c.checked = true;
          c.value = periode + "|" + it.kode; c.setAttribute("data-nominal", it.nominal);
          lab.appendChild(c); bayarable++;
        } else {
          var sp = document.createElement("span"); sp.style.width = "1em"; lab.appendChild(sp);
        }
        var txt = document.createElement("div");
        txt.innerHTML = "<div class=\"fw-semibold\"></div><div class=\"small text-secondary\"></div>";
        txt.children[0].textContent = it.nama;
        txt.children[1].textContent = it.st === "BEBAS" ? "—" : it.st === "LUNAS" ? "sudah dibayar" : (it.st === "SEBAGIAN" ? "sisa " : "") + rp(it.nominal);
        lab.appendChild(txt);
        var badge = document.createElement("span");
        badge.className = "badge text-" + st[0] + "-emphasis bg-" + st[0] + "-subtle";
        badge.textContent = st[1];
        li.appendChild(lab); li.appendChild(badge); ul.appendChild(li);
      });
      document.getElementById("dm-foot").classList.toggle("d-none", !bayarable);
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
    if (body.querySelectorAll('tr').length <= 1) { alert('Minimal harus ada satu jenis iuran.'); return; }
    var nama = (b.closest('tr').querySelector('input[name="nama"]') || {}).value || 'jenis iuran ini';
    if (confirm('Hapus "' + nama + '"? Berlaku setelah klik Simpan. Tagihan lama tidak berubah.')) b.closest('tr').remove();
  });
  form.addEventListener('submit', function () {
    body.querySelectorAll('tr').forEach(function (tr, i) { var cb = tr.querySelector('input[name="aktif"]'); if (cb) cb.value = String(i); });
  }, true);
})();

// Rincian pengeluaran: tambah/hapus baris + total otomatis
(function () {
  var box = document.getElementById('rincian-rows');
  if (!box) return;
  var totalEl = document.getElementById('rincian-total');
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
    var rows = box.querySelectorAll('.rincian-row');
    var row = b.closest('.rincian-row');
    if (rows.length > 1) row.remove(); else row.querySelectorAll('input').forEach(function (i) { i.value = ''; });
    hitung();
  });
  document.getElementById('tambah-rincian').addEventListener('click', function () {
    var src = box.querySelector('.rincian-row');
    var row = src.cloneNode(true);
    row.querySelectorAll('input').forEach(function (i) { i.value = ''; i.placeholder = i.name === 'r_nama' ? 'Nama barang / keperluan' : '0'; });
    box.appendChild(row);
    pasang(row);
    row.querySelector('input').focus();
  });
  box.querySelectorAll('.rincian-row').forEach(function (row) {
    var m = row.querySelector('input[name="r_nominal"]');
    m.removeAttribute('data-money');
    pasang(row);
  });
  // Formulir: wajib ada minimal satu rincian terisi
  box.closest('form').addEventListener('submit', function (e) {
    var ok = Array.prototype.some.call(box.querySelectorAll('.rincian-row'), function (r) { return r.querySelector('[name="r_nama"]').value.trim() && angka(r.querySelector('[name="r_nominal"]').value) > 0; });
    if (!ok) { e.preventDefault(); alert('Isi minimal satu rincian (nama dan nominal).'); }
  });
})();
