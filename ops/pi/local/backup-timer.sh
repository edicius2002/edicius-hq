#!/bin/bash
set -euo pipefail
db=${1:?Expected database name}
[[ $db =~ ^edicius_stage_[0-9a-f]{12}$ ]]
bash "$HOME/.local/share/edicius-hq/app/ops/pi/local/backup.sh" "$db"
cd "$HOME/.config/systemd/user"
cat > edicius-hq-backup.service <<EOF
[Unit]
Description=Edicius HQ local database archive
Requires=edicius-pg18.service
After=edicius-pg18.service
[Service]
Type=oneshot
ExecStart=/bin/bash %h/.local/share/edicius-hq/app/ops/pi/local/backup.sh $db
EOF
cat > edicius-hq-backup.timer <<'EOF'
[Unit]
Description=Daily Edicius HQ archive
[Timer]
OnCalendar=*-*-* 08:30:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now edicius-hq-backup.timer
