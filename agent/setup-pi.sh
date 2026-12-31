#!/usr/bin/env bash
# Turns a Raspberry Pi (Raspberry Pi OS) with an Epson L3250 on USB into the print station.
# Safe to run again. Usage: bash setup-pi.sh
set -euo pipefail

SITE="${KIOSK_SERVER_URL:-https://qr-print-kiosk-eosin.vercel.app}"
AGENT_URL="https://raw.githubusercontent.com/ag8nt/qr-printer/main/agent/kiosk-agent.mjs"
ENV_FILE=/etc/kiosk-agent.env
QUEUE=EPSON_L3250

stop() { echo; echo "STOPPED: $1"; exit 1; }

[ "$(uname -s)" = Linux ] || stop "Run this on the Raspberry Pi, not on the laptop."
command -v apt-get >/dev/null || stop "This needs Raspberry Pi OS."

echo "1/5 Installing print software (a few minutes)..."
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
  nodejs cups cups-client cups-filters ghostscript poppler-utils printer-driver-escpr curl ca-certificates >/dev/null
sudo systemctl enable --now cups >/dev/null 2>&1
# Never keep copies of students' files.
sudo cupsctl PreserveJobFiles=No
sleep 3

echo "2/5 Looking for the Epson on USB..."
uri=""
for _ in 1 2 3 4 5 6; do
  devices="$(sudo lpinfo -v 2>/dev/null || true)"
  uri="$(awk '$2 ~ /^usb:\/\/EPSON/ { print $2; exit }' <<<"$devices")"
  [ -n "$uri" ] && break
  sleep 5
done
[ -n "$uri" ] || stop "No Epson found. Turn it on, plug its USB cable into the Pi, and run this again."
models="$(sudo lpinfo -m)"
model="$(awk '/L3250/ && /escpr/ { print $1; exit }' <<<"$models")"
[ -n "$model" ] || stop "The Epson L3250 driver is missing."
sudo lpadmin -p "$QUEUE" -E -v "$uri" -m "$model" -o PageSize=A4 -o printer-error-policy=retry-current-job
sudo lpadmin -d "$QUEUE"
echo "    Found $uri"

echo "3/5 Connecting to the kiosk website..."
if sudo test -s "$ENV_FILE"; then
  echo "    Using the saved agent secret. (To change it: sudo rm $ENV_FILE, then run this again.)"
else
  read -rsp "    Paste KIOSK_AGENT_SECRET (it stays hidden), then press Enter: " secret </dev/tty
  echo
  secret="$(tr -d '[:space:]"' <<<"$secret")"
  [ -n "$secret" ] || stop "No secret was pasted."
  code="$(curl -s -o /dev/null -w '%{http_code}' -H @- "$SITE/api/station/jobs/setup-check/pdf" <<<"Authorization: Bearer $secret" || true)"
  [ "$code" != 401 ] || stop "The website rejected that secret. Copy it again."
  [ "$code" = 404 ] || stop "Could not check the secret (answer: $code). Check the Pi's internet."
  printf 'KIOSK_SERVER_URL=%s\nKIOSK_AGENT_SECRET=%s\n' "$SITE" "$secret" |
    sudo install -m 600 -o root -g root /dev/stdin "$ENV_FILE"
fi

echo "4/5 Installing the station so it starts by itself..."
id kiosk >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin kiosk
tmp="$(mktemp)"
curl -fsSL "$AGENT_URL" -o "$tmp"
sudo install -D -m 644 "$tmp" /opt/kiosk-agent/kiosk-agent.mjs
rm -f "$tmp"
sudo tee /etc/systemd/system/kiosk-agent.service >/dev/null <<UNIT
[Unit]
Description=KioskPrint station agent
Wants=network-online.target
After=network-online.target cups.service

[Service]
User=kiosk
EnvironmentFile=$ENV_FILE
ExecStart=/usr/bin/node /opt/kiosk-agent/kiosk-agent.mjs
Restart=always
RestartSec=5
PrivateTmp=yes
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload

read -rp "5/5 Print a free test page now? [y/N] " answer </dev/tty
if [[ "$answer" =~ ^[Yy] ]]; then
  echo "KioskPrint: the Raspberry Pi can print." | lp -d "$QUEUE" -o Ink=MONO >/dev/null
fi

echo
echo "Stop the agent on the laptop (Ctrl+C) before continuing: only one may run."
read -rp "Press Enter once it is stopped. " _ </dev/tty
sudo systemctl enable kiosk-agent >/dev/null 2>&1
sudo systemctl restart kiosk-agent
sleep 8
sudo journalctl -u kiosk-agent -n 5 --no-pager -o cat
sudo systemctl is-active --quiet kiosk-agent || stop "The station did not start. Send the lines above."
echo
echo "DONE: this Raspberry Pi is now the print station. It starts by itself when powered on."
