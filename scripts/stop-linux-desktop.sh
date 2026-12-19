#!/usr/bin/env bash
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
owner="$(id -u)"
declare -a stopped=()
for entry in /proc/[0-9]*; do
  [[ "$(stat -c %u "$entry" 2>/dev/null || true)" == "$owner" ]] || continue
  executable="$(readlink -- "$entry/exe" 2>/dev/null || true)"
  matched=false
  case "$executable" in
    "$root/gui/irmia_gui"|"$root/runtime/node/bin/node"|"$root/gui/irmia_gui (deleted)"|"$root/runtime/node/bin/node (deleted)") matched=true ;;
  esac
  if ! "$matched" && tr '\0' '\n' <"$entry/cmdline" 2>/dev/null | \
    grep -Fx -e "$root/gui/irmia_gui" -e "$root/runtime/node/bin/node" -e "$root/dist/main.js" >/dev/null; then matched=true; fi
  "$matched" || continue
  pid="${entry##*/}"
  kill -TERM "$pid" 2>/dev/null || continue
  stopped+=("$pid")
done
for ((attempt=0; attempt<100; attempt++)); do
  alive=false
  for pid in "${stopped[@]}"; do
    if [[ -r "/proc/$pid/stat" ]] && [[ "$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null)" != Z ]]; then alive=true; fi
  done
  "$alive" || exit 0
  sleep 0.1
done
echo 'Some IRMIA processes are still closing. Wait for them to exit before upgrading.' >&2
exit 1
