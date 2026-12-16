#!/usr/bin/env bash
# Let GNOME offer fingerprint login (Settings > Users) and use the reader for
# login, unlock and sudo. Without this feature the Settings row stays hidden.
set -euo pipefail
authselect enable-feature with-fingerprint
authselect current | grep -q with-fingerprint
