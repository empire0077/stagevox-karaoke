#!/bin/bash
# Turns this Mac into the StageVox server. Safe to run again to update.
set -euo pipefail

DOMAIN="${STAGEVOX_DOMAIN:-karaoke.nawapat.tech}"
TUNNEL="stagevox-karaoke"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LOGS="$HOME/Library/Logs/StageVox"
CF_CONFIG="$HOME/.cloudflared/$TUNNEL.yml"

say() { printf '\n\033[1;33m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31mหยุด: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(uname)" = Darwin ] || die "สคริปต์นี้ใช้กับ Mac เท่านั้น"
[ "$(id -u)" -ne 0 ] || die "ไม่ต้องใช้ sudo ระบบจะถามรหัสผ่านเองเมื่อจำเป็น"
case "$ROOT/" in
  "$HOME/Desktop/"* | "$HOME/Documents/"* | "$HOME/Downloads/"* | "$HOME/Library/Mobile Documents/"*)
    die "macOS ไม่ให้บริการเบื้องหลังอ่านโฟลเดอร์นี้ กรุณาย้ายไปที่ ~/stagevox-karaoke" ;;
esac

BREW="$(command -v brew || ls /opt/homebrew/bin/brew /usr/local/bin/brew 2>/dev/null | head -1 || true)"
[ -n "$BREW" ] || die "ยังไม่มี Homebrew กรุณาติดตั้งจาก https://brew.sh แล้วรันสคริปต์นี้อีกครั้ง"
PREFIX="$("$BREW" --prefix)"
export PATH="$PREFIX/opt/node@22/bin:$PREFIX/bin:$PATH"

say "1/5 ติดตั้งโปรแกรมที่จำเป็น"
"$BREW" install node@22 python@3.12 ffmpeg deno cloudflared

say "2/5 สร้างเว็บ"
cd "$ROOT"
npm ci --no-audit --no-fund
npm run build

say "3/5 ติดตั้ง AI ตัดเสียงร้อง (ครั้งแรกดาวน์โหลดไฟล์ขนาดใหญ่)"
VENV="$ROOT/local-ai-helper/.venv"
if ! "$VENV/bin/python" -c 'import sys; sys.exit(sys.version_info[:2] != (3, 12))' 2>/dev/null; then
  "$PREFIX/opt/python@3.12/bin/python3.12" -m venv --clear "$VENV"
fi
"$VENV/bin/python" -m pip install -q --upgrade pip
"$VENV/bin/python" -m pip install -q --upgrade -r "$ROOT/local-ai-helper/requirements.txt"
"$VENV/bin/python" -c 'from demucs_infer import DemucsSeparator; DemucsSeparator(model="htdemucs", device="cpu").load()'

say "4/5 เชื่อมโดเมน $DOMAIN"
if [ ! -f "$HOME/.cloudflared/cert.pem" ]; then
  echo "เบราว์เซอร์จะเปิดขึ้น: ล็อกอิน Cloudflare แล้วเลือกโดเมน ${DOMAIN#*.}"
  cloudflared tunnel login
fi
tunnel_id() {
  cloudflared tunnel list --name "$TUNNEL" --output json |
    "$VENV/bin/python" -c 'import json,sys; t=json.load(sys.stdin) or []; print(t[0]["id"] if t else "")'
}
ID="$(tunnel_id)"
if [ -z "$ID" ]; then
  cloudflared tunnel create "$TUNNEL"
  ID="$(tunnel_id)"
fi
[ -f "$HOME/.cloudflared/$ID.json" ] ||
  die "tunnel $TUNNEL ถูกสร้างจากเครื่องอื่น ลบใน Cloudflare Zero Trust > Networks > Tunnels แล้วรันใหม่"
cat > "$CF_CONFIG" <<YML
tunnel: $ID
credentials-file: $HOME/.cloudflared/$ID.json
ingress:
  - hostname: $DOMAIN
    service: http://127.0.0.1:8080
  - service: http_status:404
YML
cloudflared --config "$CF_CONFIG" tunnel route dns "$TUNNEL" "$DOMAIN" ||
  die "ตั้ง DNS ของ $DOMAIN ไม่ได้ ถ้ามี record ชื่อนี้อยู่แล้ว ให้ลบใน Cloudflare DNS แล้วรันใหม่"

say "5/5 ตั้งให้เปิดเองทุกครั้งที่เปิดเครื่อง (ต้องใช้รหัสผ่าน Mac)"
mkdir -p "$LOGS"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# service <name> <working dir> <command...>
service() {
  local label="tech.nawapat.stagevox.$1" dir="$2" plist
  shift 2
  plist="$TMP/$label.plist"
  "$VENV/bin/python" - "$plist" "$label" "$dir" "$LOGS" "$PATH" "https://$DOMAIN" "$@" <<'PY'
import os, plistlib, pwd, sys
out, label, cwd, logs, path, url, *cmd = sys.argv[1:]
log = f"{logs}/{label.rsplit('.', 1)[1]}.log"
plistlib.dump({
    "Label": label,
    "UserName": pwd.getpwuid(os.getuid()).pw_name,
    "WorkingDirectory": cwd,
    "ProgramArguments": cmd,
    "EnvironmentVariables": {
        "PATH": path, "HOME": os.environ["HOME"], "PORT": "8080",
        "STAGEVOX_PUBLIC_URL": url, "PYTHONUNBUFFERED": "1",
    },
    "RunAtLoad": True,
    "KeepAlive": True,
    "StandardOutPath": log,
    "StandardErrorPath": log,
}, open(out, "wb"))
PY
  sudo launchctl bootout "system/$label" 2>/dev/null || true
  sudo install -o root -g wheel -m 644 "$plist" "/Library/LaunchDaemons/$label.plist"
  # bootout finishes in the background; retry until the old copy is gone

  for _ in 1 2 3 4 5 6 7 8 9 10; do
    sudo launchctl bootstrap system "/Library/LaunchDaemons/$label.plist" 2>/dev/null && return 0
    sleep 1
  done
  die "เริ่มบริการ $label ไม่ได้"
}
service ai "$ROOT/local-ai-helper" "$VENV/bin/python" server.py
# caffeinate keeps the Mac awake while the site is up
service web "$ROOT" /usr/bin/caffeinate -is "$PREFIX/opt/node@22/bin/node" server.js
service tunnel "$HOME" "$PREFIX/bin/cloudflared" --no-autoupdate --config "$CF_CONFIG" tunnel run

say "ตรวจการทำงาน"
check() {

  for _ in $(seq 1 30); do
    case "$(curl -fsS -m 5 "$2" 2>/dev/null || true)" in *"$3"*) echo "  ✓ $1"; return 0 ;; esac
    sleep 2
  done
  echo "  ✗ $1 — ดู log ที่ $LOGS"
  return 1
}
OK=0
check "AI ตัดเสียงร้อง" http://127.0.0.1:8080/api/ai/health '"available":true' || OK=1
check "เว็บบนเครื่องนี้" http://127.0.0.1:8080/api/health '"ok"' || OK=1
check "https://$DOMAIN" "https://$DOMAIN/api/health" '"ok"' || OK=1
[ "$OK" -eq 0 ] || die "มีบางส่วนยังไม่ทำงาน"
printf '\nเสร็จแล้ว เปิด https://%s ได้จากทุกเครื่อง\n' "$DOMAIN"
