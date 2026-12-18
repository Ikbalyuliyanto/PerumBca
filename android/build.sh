#!/usr/bin/env bash
# Build APK Perum BCA tanpa Gradle/Android Studio: aapt2 → javac → d8 → zipalign → apksigner.
# Pakai: bash android/build.sh          (hasil: android/build/PerumBCA-<versi>.apk)
# Butuh: Android SDK (build-tools 35, platform android-35) dan JDK 11+.
# Kunci tanda tangan di android/keystore/ (JANGAN hilang & jangan di-commit: update aplikasi wajib pakai kunci yang sama).
set -euo pipefail
cd "$(dirname "$0")"
SDK="${ANDROID_HOME:-${LOCALAPPDATA:-$HOME/AppData/Local}/Android/Sdk}"
SDK="$(cygpath -u "$SDK" 2>/dev/null || echo "$SDK")"
BT="$SDK/build-tools/35.0.0"
JAR="$SDK/platforms/android-35/android.jar"
EXE=""; [ -f "$BT/aapt2.exe" ] && EXE=".exe"
BAT=""; [ -f "$BT/d8.bat" ] && BAT=".bat"
VERSI=$(grep -o 'versionName="[^"]*"' AndroidManifest.xml | cut -d'"' -f2)

rm -rf build && mkdir -p build/res build/gen build/classes build/dex
echo "▸ resource"
"$BT/aapt2$EXE" compile --dir res -o build/res.zip
"$BT/aapt2$EXE" link -o build/unsigned.apk -I "$JAR" --manifest AndroidManifest.xml --min-sdk-version 23 --target-sdk-version 35 --java build/gen build/res.zip --auto-add-overlay
echo "▸ kompilasi java"
javac -nowarn -source 8 -target 8 -encoding UTF-8 -bootclasspath "$JAR" -classpath "$JAR" -d build/classes $(find src build/gen -name '*.java') 2>&1 | grep -v "bootstrap classpath\|^warning\|^1 warning\|-source 8\|options" || true
[ -n "$(find build/classes -name 'MainActivity.class')" ] || { echo "kompilasi gagal"; exit 1; }
echo "▸ dex"
"$BT/d8$BAT" --release --min-api 23 --lib "$JAR" --output build/dex $(find build/classes -name '*.class')
(cd build/dex && zip -qj ../unsigned.apk classes.dex 2>/dev/null) || (cd build && powershell -NoProfile -Command "Add-Type -A System.IO.Compression.FileSystem; \$z=[IO.Compression.ZipFile]::Open('unsigned.apk','Update'); [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile(\$z,'dex\\classes.dex','classes.dex'); \$z.Dispose()")
echo "▸ zipalign + tanda tangan"
"$BT/zipalign$EXE" -f -p 4 build/unsigned.apk build/aligned.apk
KS=keystore/iuranbca.jks
[ -f "$KS" ] || { echo "Keystore $KS belum ada. Jalankan: bash android/buat-keystore.sh"; exit 1; }
PASS=$(cat keystore/password.txt)
"$BT/apksigner$BAT" sign --ks "$KS" --ks-pass "pass:$PASS" --key-pass "pass:$PASS" --ks-key-alias iuranbca --out "build/PerumBCA-$VERSI.apk" build/aligned.apk
"$BT/apksigner$BAT" verify --print-certs "build/PerumBCA-$VERSI.apk" | head -3
ls -la "build/PerumBCA-$VERSI.apk"
