#!/bin/sh
# Install sample-tool on macOS.
set -eu

[ "$(uname -s)" = Darwin ] || { echo "this installer is for macOS" >&2; exit 1; }

here=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
target="$HOME/Library/Application Support/sample-tool"
mkdir -p "$target"
cp -R "$here/src" "$here/package.json" "$target/"
echo "installed to $target"
