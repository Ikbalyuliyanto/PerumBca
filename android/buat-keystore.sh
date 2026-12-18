#!/usr/bin/env bash
# Buat kunci tanda tangan APK (sekali saja). Simpan cadangan folder android/keystore/ di tempat aman:
# tanpa kunci ini, versi baru aplikasi TIDAK bisa dipasang menimpa versi lama di HP warga.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p keystore
[ -f keystore/iuranbca.jks ] && { echo "Keystore sudah ada, tidak dibuat ulang."; exit 0; }
PASS=$(node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))")
printf '%s' "$PASS" > keystore/password.txt
keytool -genkeypair -keystore keystore/iuranbca.jks -storetype PKCS12 -alias iuranbca -keyalg RSA -keysize 3072 -validity 10000 \
  -storepass "$PASS" -keypass "$PASS" -dname "CN=Iuran BCA, O=Bumi Cikarang Asri, C=ID"
echo "Keystore dibuat: android/keystore/iuranbca.jks (password di android/keystore/password.txt)"
