#!/usr/bin/env bash
# Ganti isi database LOKAL dengan salinan terbaru dari STB (data STB tidak diubah).
# Pakai (Git Bash, dari folder proyek):  bash scripts/tarik-data-stb.sh
# Butuh: kunci SSH ~/.ssh/hg680p_agent, PostgreSQL 17 lokal, .env lokal (user perumbca).
set -euo pipefail
STB="${STB:-root@192.168.15.35}"
PGBIN="${PGBIN:-/c/Program Files/PostgreSQL/17/bin}"
SSH_OPTS=(-i "$HOME/.ssh/hg680p_agent" -o UserKnownHostsFile="$HOME/.ssh/known_hosts_b860h" -o HostKeyAlias=b860h-1g)
DUMP="$(mktemp -d)/perumbca-stb.dump"

echo "1/3 Ambil salinan dari STB…"
ssh "${SSH_OPTS[@]}" "$STB" "docker exec postgres pg_dump -U perumbca -Fc --no-owner --no-privileges perumbca" > "$DUMP"

echo "2/3 Kosongkan database lokal…"
export PGPASSWORD=perumbca123
"$PGBIN/psql.exe" -h localhost -U perumbca -d perumbca -w -q -v ON_ERROR_STOP=1 -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"

echo "3/3 Pulihkan…"
"$PGBIN/pg_restore.exe" -h localhost -U perumbca -d perumbca -w --no-owner --no-privileges "$(cygpath -w "$DUMP")"
rm -f "$DUMP"
"$PGBIN/psql.exe" -h localhost -U perumbca -d perumbca -w -tAc "SELECT 'Selesai: ' || (SELECT count(*) FROM \"Rumah\") || ' rumah, ' || (SELECT count(*) FROM \"Pembayaran\") || ' pembayaran.'"
