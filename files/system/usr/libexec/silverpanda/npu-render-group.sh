#!/usr/bin/bash
# Put admin users (wheel) in the render group, which limits.d gives the NPU's
# unlimited locked memory (90-silverpanda-npu.conf). Runs at every boot before
# logins, so users added later get it after their next reboot.
set -euo pipefail

# On Silverblue the group is only in /usr/lib/group; usermod needs it in /etc.
if ! /usr/bin/grep -q '^render:' /etc/group; then
  /usr/bin/grep '^render:' /usr/lib/group >>/etc/group
fi
if [[ -e /etc/gshadow ]] && ! /usr/bin/grep -q '^render:' /etc/gshadow; then
  echo 'render:!::' >>/etc/gshadow
fi

members=$(/usr/bin/getent group wheel | /usr/bin/cut -d: -f4)
for user in ${members//,/ }; do
  if ! /usr/bin/id -nG "$user" | /usr/bin/tr ' ' '\n' | /usr/bin/grep -qx render; then
    /usr/sbin/usermod -aG render "$user"
    echo "SilverPanda: added $user to render (NPU locked memory)"
  fi
done
