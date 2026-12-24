#!/bin/sh
# Install sample-tool on Linux.
set -eu

[ "$(uname -s)" = Linux ] || { echo "this installer is for Linux" >&2; exit 1; }

here=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
target="${XDG_DATA_HOME:-$HOME/.local/share}/sample-tool"
mkdir -p "$target"
cp -R "$here/src" "$here/package.json" "$target/"
echo "installed to $target"
