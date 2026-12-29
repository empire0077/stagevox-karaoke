#!/bin/bash
# Stops the StageVox services. Keeps the code, song cache and Cloudflare tunnel.
set -euo pipefail
for name in tunnel web ai; do
  label="tech.nawapat.stagevox.$name"
  sudo launchctl bootout "system/$label" 2>/dev/null || true
  sudo rm -f "/Library/LaunchDaemons/$label.plist"
done
echo "หยุดบริการ StageVox แล้ว"
