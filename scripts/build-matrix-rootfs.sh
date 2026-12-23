#!/bin/bash
# Build the minimal WSL2 rootfs bundled with the Windows Matrix installer.
# Includes Tuwunel + its runtime libraries, dnsmasq for LAN federation DNS,
# hostname (used by the Windows WSL ingress proxy lookup), and certificates.
# Run inside a WSL distro that has /opt/tuwunel/usr/sbin/tuwunel installed:
#   bash scripts/build-matrix-rootfs.sh /mnt/d/path/to/tuwunel-rootfs.tar.gz
set -euo pipefail
OUT="${1:-/mnt/d/leisure/agent-im/dist/matrix-build/tuwunel-rootfs.tar.gz}"
R=/tmp/tuwunel-rootfs
rm -rf "$R"
mkdir -p "$R"/opt/agentim "$R"/etc/tuwunel "$R"/var/lib/tuwunel "$R"/var/log "$R"/tmp "$R"/root \
  "$R"/usr/bin "$R"/usr/lib/x86_64-linux-gnu "$R"/usr/lib64 "$R"/usr/sbin \
  "$R"/dev "$R"/proc "$R"/sys "$R"/run "$R"/mnt "$R"/etc/ssl/certs
chmod 1777 "$R/tmp"
chmod 700 "$R/root"
ln -s usr/bin "$R/bin"
ln -s usr/sbin "$R/sbin"
ln -s usr/lib "$R/lib"
ln -s usr/lib64 "$R/lib64"
cp -a /opt/tuwunel/usr/sbin/tuwunel "$R/opt/agentim/tuwunel"
cp -a /opt/tuwunel/etc/tuwunel/tuwunel.toml "$R/etc/tuwunel/tuwunel.toml"
cp -a /usr/bin/dash "$R/usr/bin/dash"
cp -a /usr/bin/base64 "$R/usr/bin/base64"
cp -a /usr/bin/mkdir "$R/usr/bin/mkdir"
cp -a /usr/bin/printf "$R/usr/bin/printf"
ln -s dash "$R/usr/bin/sh"
copy_with_libs() {
  local bin="$1"
  cp -L "$bin" "$R$bin"
  ldd "$bin" 2>/dev/null | awk '/=> \// {print $3} /^\// {print $1}' | while read -r lib; do
    [ -n "$lib" ] || continue
    [ -e "$R$lib" ] && continue
    mkdir -p "$R$(dirname "$lib")"
    cp -L "$lib" "$R$lib"
  done
}
for f in libc.so.6 libm.so.6 libgcc_s.so.1 libselinux.so.1 libpcre2-8.so.0.11.2; do
  [ -e "/lib/x86_64-linux-gnu/$f" ] && cp -a "/lib/x86_64-linux-gnu/$f" "$R/usr/lib/x86_64-linux-gnu/$f"
done
ln -sf libpcre2-8.so.0.11.2 "$R/usr/lib/x86_64-linux-gnu/libpcre2-8.so.0"
cp -a /lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 "$R/usr/lib64/ld-linux-x86-64.so.2"
copy_with_libs /usr/sbin/dnsmasq
copy_with_libs /usr/bin/hostname
copy_with_libs /usr/bin/mount
printf "root:x:0:0:root:/root:/bin/sh\n" > "$R/etc/passwd"
printf "root:x:0:\n" > "$R/etc/group"
printf "127.0.0.1 localhost\n" > "$R/etc/hosts"
printf "" > "$R/etc/resolv.conf"
cp -a /etc/ssl/certs/ca-certificates.crt "$R/etc/ssl/certs/ca-certificates.crt"
: > "$R/var/log/tuwunel.log"
tar --numeric-owner -czpf "$OUT" -C "$R" .
ls -lh "$OUT"
rm -rf "$R"
