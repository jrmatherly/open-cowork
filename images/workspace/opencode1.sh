#!/bin/sh
# v1's global config dir is the read-only image dir, so config or plugins left on the member's volume never load.
XDG_CONFIG_HOME=/usr/local/share/opencode1 exec /usr/local/bin/opencode "$@"
