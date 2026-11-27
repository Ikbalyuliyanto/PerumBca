'use strict';
// Bangun ulang subset ikon Tabler: src/public/dasher/css/icons.css + fonts/tabler-subset.otf.
// Jalankan setelah menambah ikon `ti-*` baru di tampilan:
//   npm i --no-save opentype.js@1.3.4
//   node scripts/icons-subset.js <path/ke/tabler-icons.ttf> <path/ke/tabler-icons.min.css>
// Sumber: paket @tabler/icons-webfont v2.47 (fonts/tabler-icons.ttf dan tabler-icons.min.css di akar paket).
const fs = require('fs');
const path = require('path');
const ot = require('opentype.js');

const [ttfPath, cssPath] = process.argv.slice(2);
if (!ttfPath || !cssPath) { console.error('Pakai: node scripts/icons-subset.js <ttf> <css>'); process.exit(1); }
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'src/public/dasher/css');

// 1. Pindai ikon yang dipakai.
const used = new Set();
const scan = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) scan(p);
    else if (/\.(ejs|js)$/.test(e.name)) for (const m of fs.readFileSync(p, 'utf8').matchAll(/\bti-[a-z0-9-]+/g)) used.add(m[0]);
  }
};
['src/views', 'src/public/js', 'src/public/dasher/js', 'src/routes', 'src/lib', 'src/config'].forEach((d) => scan(path.join(ROOT, d)));

// 2. Nonaktifkan GSUB/GPOS (ligatur) yang tidak bisa dibaca opentype.js.
const buf = fs.readFileSync(ttfPath);
for (let i = 0, n = buf.readUInt16BE(4); i < n; i++) {
  const o = 12 + i * 16;
  const tag = buf.toString('latin1', o, o + 4);
  if (tag === 'GSUB' || tag === 'GPOS') buf.write('zz' + tag.slice(2), o, 'latin1');
}
const src = ot.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
const css = fs.readFileSync(cssPath, 'utf8');
const base = (css.match(/\.ti\{[^}]*\}/) || [''])[0];

// 3. Ambil glyph yang dipakai.
const glyphs = [src.glyphs.get(0)];
const rules = [];
for (const name of [...used].sort()) {
  const key = `.${name}:before{content:"\\`;
  const i = css.indexOf(key);
  if (i < 0) { if (name !== 'ti-') console.warn('tidak ada di Tabler:', name); continue; }
  const hex = css.slice(i + key.length, css.indexOf('"', i + key.length));
  const cp = parseInt(hex, 16);
  const g = src.charToGlyph(String.fromCodePoint(cp));
  glyphs.push(new ot.Glyph({ name, unicode: cp, advanceWidth: g.advanceWidth, path: g.path }));
  rules.push(`.${name}:before{content:"\\${hex}"}`);
}

// 4. Tulis font + CSS.
const font = new ot.Font({ familyName: 'tabler-icons', styleName: 'Regular', unitsPerEm: src.unitsPerEm, ascender: src.ascender, descender: src.descender, glyphs });
fs.writeFileSync(path.join(OUT, 'fonts/tabler-subset.otf'), Buffer.from(font.toArrayBuffer()));
const ver = Date.now().toString(36);
fs.writeFileSync(path.join(OUT, 'icons.css'),
  `/* Subset Tabler Icons (MIT). Dibuat oleh scripts/icons-subset.js */\n`
  + `@font-face{font-family:"tabler-icons";font-style:normal;font-weight:400;font-display:block;src:url("./fonts/tabler-subset.otf?v=${ver}") format("opentype")}\n`
  + `${base}\n${rules.join('\n')}\n`);
console.log(`${rules.length} ikon ditulis.`);
