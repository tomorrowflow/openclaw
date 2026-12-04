#!/usr/bin/env bash
# Onboards one board into SecObserve and scans it once, so the Workboard shows
# data from day one. Called by the Security stage of workboard-project-setup.sh:
#   ssh frogger@zotac2080 secobserve/onboard-product.sh <board> <owner/repo>
set -euo pipefail
[ "$#" -eq 2 ] || { echo "usage: $0 <board> <owner/repo>" >&2; exit 64; }
DIR="${SECOBSERVE_HOME:-$HOME/secobserve}"
cd "$DIR"
python3 soctl.py onboard "$1" "$2"
bash scan.sh "$1"
