#!/usr/bin/env bash
set -euo pipefail
umask 022

if (( $# < 4 || $# > 5 )); then
  echo 'Usage: package-ubuntu.sh SHARED_PAYLOAD LINUX_GUI_BUNDLE NODE_ROOT OUTPUT_DIR [PYTHON_VENV]' >&2
  exit 2
fi
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
shared="$(cd -- "$1" && pwd -P)"
gui_bundle="$(cd -- "$2" && pwd -P)"
node_root="$(cd -- "$3" && pwd -P)"
mkdir -p -- "$4"
output="$(cd -- "$4" && pwd -P)"
[[ "$(uname -m)" == x86_64 ]] || { echo 'Build on Ubuntu amd64.' >&2; exit 1; }
source /etc/os-release
case "${ID:-}:${VERSION_ID:-}" in
  ubuntu:24.04|ubuntu:26.04) ubuntu_release="$VERSION_ID" ;;
  *) echo 'Supported build targets: Ubuntu 24.04 and 26.04 amd64.' >&2; exit 1 ;;
esac
[[ -x "$gui_bundle/irmia_gui" && -x "$node_root/bin/node" && -f "$shared/dist/main.js" ]] || {
  echo 'Missing compiled GUI, backend or Linux Node runtime.' >&2; exit 1;
}
"$node_root/bin/node" -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)' || {
  echo 'Node.js 22 or later is required.' >&2; exit 1;
}
version="$("$node_root/bin/node" -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$root/package.json")"
payload_version="$("$node_root/bin/node" -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$shared/package.json")"
[[ "$version" == "$payload_version" ]] || { echo 'Backend/source version mismatch.' >&2; exit 1; }
"$node_root/bin/node" "$root/packaging/builtin-payload.mjs" --check --require-official-extensions \
  --repo "$root" --pkg "$shared"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$ ]] || exit 2
deb_revision="${IRMIA_DEBIAN_REVISION:-1}"
[[ "$deb_revision" =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid IRMIA_DEBIAN_REVISION.' >&2; exit 2; }
deb_version="${version/-beta./~beta.}-$deb_revision"
stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT
app="$stage/opt/irmia-agent"
mkdir -p -- "$app/scripts" "$app/runtime" "$app/docs" "$stage/DEBIAN" "$stage/usr/bin" \
  "$stage/usr/share/applications" "$stage/usr/share/icons/hicolor/256x256/apps" "$stage/usr/share/doc/irmia-agent"

# 共享载荷已经过公开技能/角色包白名单与指纹检查；不复制 Windows GUI、运行时或本机配置。
for item in dist skills packs LICENSE package.json config.example.json; do
  [[ -e "$shared/$item" ]] || { echo "Shared payload missing $item" >&2; exit 1; }
  cp -a -- "$shared/$item" "$app/"
done
cp -a -- "$gui_bundle" "$app/gui"
cp -a -- "$node_root" "$app/runtime/node"
python_dep=python3
if [[ -n "${5:-}" ]]; then
  [[ -x "$5/bin/python3" ]] || { echo 'Python virtual environment is missing.' >&2; exit 1; }
  "$5/bin/python3" -I -c 'import importlib.metadata as m, pathlib, sys; pairs=[s.split("==") for s in pathlib.Path(sys.argv[1]).read_text().splitlines() if s.strip()]; assert all(m.version(name)==version for name,version in pairs), "Ubuntu runtime dependency version mismatch"' "$root/scripts/ubuntu-runtime-requirements.txt"
  python_series="$("$5/bin/python3" -I -c 'import sys; print("%s.%s" % sys.version_info[:2])')"
  system_python_series="$(python3 -I -c 'import sys; print("%s.%s" % sys.version_info[:2])')"
  [[ "$python_series" == "$system_python_series" ]] || { echo 'Python venv must match the target system Python ABI.' >&2; exit 1; }
  cp -a -- "$5" "$app/runtime/python"
  install -m 0644 "$root/scripts/ubuntu-runtime-requirements.txt" "$app/runtime/python/requirements.lock"
  # venv follows the target Ubuntu Python ABI; do not ship build-machine pip entry points.
  rm -f -- "$app/runtime/python/bin/activate" "$app/runtime/python/bin/activate.csh" \
    "$app/runtime/python/bin/activate.fish" "$app/runtime/python/bin/Activate.ps1" \
    "$app/runtime/python/bin/pip" "$app/runtime/python/bin/pip3"
  find "$app/runtime/python/bin" -maxdepth 1 -type f -name 'pip3.*' -delete
  sed -i '/^command =/d' "$app/runtime/python/pyvenv.cfg"
  find "$app/runtime/python" -type d -name __pycache__ -prune -exec rm -rf -- {} +
  python_minor="${python_series#*.}"
  python_dep="python3 (>= $python_series), python3 (<< ${python_series%%.*}.$((python_minor + 1)))"
fi
chmod 0755 "$stage"
find "$app" -type d -exec chmod 0755 {} +
find "$app" -type f -exec chmod 0644 {} +
chmod 0755 "$app/gui/irmia_gui" "$app/runtime/node/bin/node"
find "$app/runtime/node/lib/node_modules" -type f -path '*/bin/*' -exec chmod 0755 {} +
find "$app" -type f -name '*.sh' -exec chmod 0755 {} +
find "$app/dist" -type f -name '*.map' -delete
install -m 0755 "$root/scripts/start-linux-desktop.sh" "$root/scripts/stop-linux-desktop.sh" "$app/scripts/"
install -m 0644 "$root/scripts/irmia-agent.service" "$app/scripts/"
sed -i 's|/usr/bin/node /opt/irmia-agent/dist/|/opt/irmia-agent/runtime/node/bin/node /opt/irmia-agent/dist/|' "$app/scripts/irmia-agent.service"
sed -i '/^Environment=NODE_ENV=production/a Environment=PATH=/opt/irmia-agent/runtime/python/bin:/opt/irmia-agent/runtime/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' "$app/scripts/irmia-agent.service"
install -m 0644 "$root/docs/linux-compatibility.md" "$app/docs/"
install -m 0644 "$root/LICENSE" "$stage/usr/share/doc/irmia-agent/copyright"
icon="$root/brand/export/irmia-mark-blue-256.png"
[[ -f "$icon" ]] || icon="$root/gui/assets/brand/mark-48-blue.png"
if [[ -f "$icon" ]]; then
  install -m 0644 "$icon" "$stage/usr/share/icons/hicolor/256x256/apps/irmia-agent.png"
fi
cat >"$stage/usr/bin/irmia" <<'SH'
#!/bin/sh
exec /opt/irmia-agent/scripts/start-linux-desktop.sh "$@"
SH
cat >"$stage/usr/bin/irmia-stop" <<'SH'
#!/bin/sh
exec /opt/irmia-agent/scripts/stop-linux-desktop.sh "$@"
SH
chmod 0755 "$stage/usr/bin/irmia" "$stage/usr/bin/irmia-stop"
cat >"$stage/usr/share/applications/irmia-agent.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=IRMIA
Comment=Local resident agent
Exec=/usr/bin/irmia
Icon=irmia-agent
Terminal=false
Categories=Utility;
StartupNotify=true
DESKTOP

installed_size="$(du -sk "$stage/opt" "$stage/usr" | awk '{s+=$1} END{print s}')"
cat >"$stage/DEBIAN/control" <<CONTROL
Package: irmia-agent
Version: $deb_version
Section: utils
Priority: optional
Architecture: amd64
Maintainer: IRMIA contributors
Installed-Size: $installed_size
Depends: bash, libc6 (>= 2.35), libstdc++6, libgtk-3-0t64, libayatana-appindicator3-1, libblkid1, liblzma5, libx11-6, libepoxy0, libegl1, libgl1, libgles2, $python_dep, python3-pil, dbus-bin
Recommends: fonts-noto-cjk, ripgrep, python3-gi, xdotool, wmctrl, x11-xserver-utils, xdg-desktop-portal, xdg-desktop-portal-gtk
Homepage: https://github.com/irmia2026/I.R.M.I.A/
Description: IRMIA local resident agent and desktop interface
 Desktop and backend for Ubuntu $ubuntu_release amd64, including a Node.js runtime.
 Includes the computer and browser control extensions, both disabled by default.
 Browser control uses an installed Chrome, Edge or Chromium browser.
 Settings and user data are stored in per-user XDG directories outside /opt.
CONTROL

# 升级/卸载前禁止改写正在运行的载荷；不杀其他 Node 应用，也不在 root 下启动用户后端。
cat >"$stage/DEBIAN/preinst" <<'SH'
#!/bin/sh
set -eu
for entry in /proc/[0-9]*/cmdline; do
  if tr '\0' '\n' <"$entry" 2>/dev/null | grep -Fx \
    -e /opt/irmia-agent/gui/irmia_gui -e /opt/irmia-agent/runtime/node/bin/node -e /opt/irmia-agent/dist/main.js >/dev/null; then
    echo 'IRMIA is still running. Run irmia-stop as the desktop user, then retry installation/removal.' >&2
    exit 1
  fi
done
exit 0
SH
cp -- "$stage/DEBIAN/preinst" "$stage/DEBIAN/prerm"
cat >"$stage/DEBIAN/postinst" <<'SH'
#!/bin/sh
set -eu
if [ -x /usr/bin/update-desktop-database ]; then /usr/bin/update-desktop-database -q || true; fi
if [ -x /usr/bin/gtk-update-icon-cache ]; then /usr/bin/gtk-update-icon-cache -q -t /usr/share/icons/hicolor || true; fi
exit 0
SH
chmod 0755 "$stage/DEBIAN/preinst" "$stage/DEBIAN/prerm" "$stage/DEBIAN/postinst"
(cd -- "$stage" && find opt usr -type f -print0 | sort -z | xargs -0 md5sum) >"$stage/DEBIAN/md5sums"
if find "$app" -name node.exe -o -name irmia_gui.exe | grep -q .; then echo 'Windows executables found in Linux payload.' >&2; exit 1; fi
if ! file "$app/gui/irmia_gui" "$app/runtime/node/bin/node" | grep -c 'ELF 64-bit.*x86-64' | grep -qx 2; then
  echo 'GUI and Node must be Linux x86_64 ELF binaries.' >&2; exit 1
fi
filename="irmia-agent-v${version}-ubuntu${ubuntu_release}-amd64.deb"
dpkg-deb --root-owner-group --build --uniform-compression -Zxz --threads-max=2 "$stage" "$output/$filename"
(cd -- "$output" && sha256sum "$filename" >"$filename.sha256")
printf '%s\n' "$output/$filename"
