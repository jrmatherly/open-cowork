# shellcheck shell=sh
# Fail open: a workspace without org skills beats a workspace that does not start.
fetch() {
  rm -rf /opt/org-skills/repo
  # The volume root is root:1000 (fsGroup), which git refuses as "dubious ownership"; uid 1000 owns a subdirectory.
  git init -q /opt/org-skills/repo && cd /opt/org-skills/repo &&
    timeout 60 git -c protocol.version=2 fetch -q --depth 1 "$REPO" "$SHA" &&
    git -c advice.detachedHead=false checkout -q FETCH_HEAD &&
    [ "$(git rev-parse HEAD)" = "$SHA" ] && rm -rf .git
}
if ! fetch; then
  cd / && rm -rf /opt/org-skills/repo
  echo "org-skills: could not fetch $SHA; starting without org skills" >&2
fi
exit 0
