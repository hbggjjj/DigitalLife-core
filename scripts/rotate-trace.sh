#!/bin/bash
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# See LICENSE for the No Claude exclusion (MITNC-1.0 Section 2).
# 把超过 N 天的 trace 按天压成 .gz（默认 30 天，保留原文件名+.gz）
set -u
DIR=${LIFE_DIR:-/var/lib/digitallife}/trace
DAYS=${1:-30}
[ -d "$DIR" ] || exit 0
find "$DIR" -maxdepth 1 -name '*.jsonl' -mtime +"$DAYS" -print0 2>/dev/null | while IFS= read -r -d '' f; do
  gzip -9 "$f" && echo "压缩 $(basename "$f")"
done
