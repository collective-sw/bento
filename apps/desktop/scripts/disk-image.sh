#!/usr/bin/env bash
# Puts an app in a disk image that opens as Bento's install window.
#
#   scripts/disk-image.sh <Bento.app> <output.dmg>
#
# Needs Python 3.11 or newer; dmgbuild is installed for the run from disk-image-requirements.txt.
set -euo pipefail

[ $# = 2 ] || { echo "Usage: disk-image.sh <Bento.app> <output.dmg>" >&2; exit 2; }
here=$(cd "$(dirname "$0")/.." && pwd)
app=$1
dmg=$2

python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' || {
  echo "disk-image.sh: needs Python 3.11 or newer, found $(python3 --version)." >&2
  exit 1
}
venv=$(mktemp -d)
trap 'rm -rf "$venv"' EXIT
python3 -m venv "$venv"
"$venv/bin/pip" install --quiet --disable-pip-version-check --only-binary :all: --require-hashes -r "$here/scripts/disk-image-requirements.txt"

rm -f "$dmg"
"$venv/bin/dmgbuild" -s "$here/scripts/disk-image-settings.py" \
  -D app="$app" -D assets="$here/assets/disk-image" Bento "$dmg"
