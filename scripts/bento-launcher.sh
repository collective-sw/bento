#!/bin/sh
set -eu

# Resolve the installed bin symlink before looking for the packaged entry point.
bento_script=$0
while [ -L "$bento_script" ]; do
  bento_directory=$(CDPATH='' cd -P -- "$(dirname -- "$bento_script")" && pwd)
  bento_script=$(readlink "$bento_script")
  case "$bento_script" in
    /*) ;;
    *) bento_script=$bento_directory/$bento_script ;;
  esac
done
bento_directory=$(CDPATH='' cd -P -- "$(dirname -- "$bento_script")" && pwd)
# A checkout's launcher, and a release from before it brought its own, use the one on PATH.
bento_node=$bento_directory/bin/node
[ -x "$bento_node" ] || bento_node=node
exec "$bento_node" "$bento_directory/dist/cli.js" "$@"
