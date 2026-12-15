#!/bin/bash
set -euo pipefail
umask 077

if [[ $# -ne 5 ]]; then
  printf 'Usage: %s VOLUME EXPECTED_VOLUME_UUID RELEASE_BUNDLE SSH_KEY KNOWN_HOSTS\n' "${0##*/}" >&2
  exit 64
fi

volume=${1%/}
expected_uuid=$2
bundle=$3
ssh_key=$4
known_hosts=$5
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
tart="$here/tart.app/Contents/MacOS/tart"
/bin/bash "$here/check-external-volume.sh" "$volume"
uuid=$(/usr/sbin/diskutil info -plist "$volume" | /usr/bin/plutil -extract VolumeUUID raw -o - -)
test "$uuid" = "$expected_uuid"

export TART_HOME="$volume/xcsh-mdm-5675/tart"
export TART_NO_AUTO_PRUNE=1
[[ -d "$TART_HOME" && ! -L "$TART_HOME" && ! -L "${TART_HOME%/*}" ]]
[[ -d "$bundle" && ! -L "$bundle" && -f "$bundle/verify-in-guest.sh" ]]
test -f "$ssh_key"
test -f "$known_hosts"

/usr/bin/codesign --verify --strict --deep "$here/tart.app"
seed=xcsh-mdm-base-26C62
evidence=$(/usr/bin/mktemp -d "$here/qualification.XXXXXXXX")
vm="xcsh-mdm-uat-${evidence##*.}"
cloned=false
vm_pid=

host_state() {
  (
    set -euo pipefail
    for file in /usr/local/bin/xcsh '/Library/Application Support/xcsh/natives'; do
      if [[ -e "$file" || -L "$file" ]]; then
        /usr/bin/stat -f '%N %i %p %u %g %m' "$file"
        if [[ -f "$file" ]]; then
          /usr/bin/shasum -a 256 "$file"
        fi
      else
        printf 'absent %s\n' "$file"
      fi
    done
    if [[ -d '/Library/Application Support/xcsh/natives' ]]; then
      /usr/bin/find '/Library/Application Support/xcsh/natives' -print0 |
        /usr/bin/xargs -0 /usr/bin/stat -f '%N %i %p %u %g %m' | LC_ALL=C /usr/bin/sort
      /usr/bin/find '/Library/Application Support/xcsh/natives' -type f -exec /usr/bin/shasum -a 256 {} + |
        LC_ALL=C /usr/bin/sort
    fi
    /usr/sbin/pkgutil --pkgs | /usr/bin/awk 'tolower($0) ~ /xcsh/' | LC_ALL=C /usr/bin/sort
    if /usr/bin/dscl . -read /Users/xcsh-mdm-uat >"$evidence/host-user.tmp" 2>/dev/null; then
      /usr/bin/shasum -a 256 "$evidence/host-user.tmp" | /usr/bin/awk '{print "UAT user digest " $1}'
    else
      printf 'UAT user absent\n'
    fi
    /bin/rm -f "$evidence/host-user.tmp"
  ) >"$1"
}

cleanup() {
  status=$?
  trap - EXIT
  if [[ "$cloned" = true ]]; then
    if [[ -n "$vm_pid" ]] && kill -0 "$vm_pid" 2>/dev/null; then
      "$tart" stop --timeout 10 "$vm" >>"$evidence/vm.log" 2>&1 || kill -TERM "$vm_pid" 2>/dev/null || true
      for ((attempt = 0; attempt < 10; attempt++)); do
        kill -0 "$vm_pid" 2>/dev/null || break
        /bin/sleep 1
      done
      kill -KILL "$vm_pid" 2>/dev/null || true
      wait "$vm_pid" || true
    fi
    "$tart" delete "$vm" >>"$evidence/vm.log" 2>&1 || status=1
  fi
  if ! host_state "$evidence/host-after.txt" ||
    ! /usr/bin/cmp -s "$evidence/host-before.txt" "$evidence/host-after.txt"; then
    printf 'The iMac host-state check failed.\n' >&2
    status=1
  fi
  printf 'Qualification evidence: %s\n' "$evidence"
  exit "$status"
}

host_state "$evidence/host-before.txt"
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"$tart" clone "$seed" "$vm" >"$evidence/vm.log" 2>&1
cloned=true
"$tart" run --no-graphics --no-clipboard "$vm" >>"$evidence/vm.log" 2>&1 &
vm_pid=$!
ip=$("$tart" ip --wait 120 "$vm")
target="xcshguest@$ip"
connection=(
  -F /dev/null
  -i "$ssh_key"
  -o BatchMode=yes
  -o ConnectTimeout=5
  -o ServerAliveInterval=15
  -o ServerAliveCountMax=3
  -o IdentitiesOnly=yes
  -o StrictHostKeyChecking=yes
  -o "UserKnownHostsFile=$known_hosts"
  -o HostKeyAlias=xcsh-mdm-seed
)
for ((attempt = 0; attempt < 30; attempt++)); do
  if /usr/bin/ssh "${connection[@]}" "$target" /usr/bin/true >/dev/null 2>&1; then
    break
  fi
  /bin/sleep 2
done
/usr/bin/ssh "${connection[@]}" "$target" '/usr/bin/uname -m; /usr/sbin/sysctl -n hw.model; /usr/bin/sw_vers' >"$evidence/guest-system.txt"
/usr/bin/scp "${connection[@]}" -r "$bundle" "$target:/Users/Shared/xcsh-mdm-qualification"
/usr/bin/ssh "${connection[@]}" "$target" '/bin/chmod 755 /Users/Shared/xcsh-mdm-qualification &&
  /usr/bin/perl -e "alarm 1200; exec @ARGV" /bin/bash /Users/Shared/xcsh-mdm-qualification/verify-in-guest.sh' 2>&1 |
  /usr/bin/tee "$evidence/verification.log"
