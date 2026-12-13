#!/bin/sh
# v1 reads global config and plugins from $XDG_CONFIG_HOME/opencode and $OPENCODE_TEST_HOME/.opencode (its home,
# else $HOME). Both point into the read-only image, so none left on the member's volume load. v1 uses that home
# for nothing else but path display and the /path reply, whose home field the client does not read.
XDG_CONFIG_HOME=/usr/local/share/opencode1 OPENCODE_TEST_HOME=/usr/local/share/opencode1 \
  exec /usr/local/bin/opencode "$@"
