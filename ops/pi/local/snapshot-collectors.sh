#!/bin/bash
set -euo pipefail
umask 077
cd "$HOME/.local/share/edicius-hq"
mkdir -p recovery
dest=$(mktemp -d recovery/collectors-XXXXXXXX)
# The current user opens the file. Only the reader runs as the collector.
sudo -u edicius-collector -- python3 -I - < app/ops/pi/local/snapshot_collectors.py > "$dest/collectors.partial"
cd "$dest"
gzip -t collectors.partial
tar -tzf collectors.partial | cut -d/ -f1 | sort | uniq -c
mv collectors.partial collectors.tgz
sha256sum collectors.tgz > SHA256SUMS
sha256sum -c SHA256SUMS
pwd
