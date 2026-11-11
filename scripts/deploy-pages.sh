#!/usr/bin/env bash
# Publish the built wallet to the `pages` branch of a git remote.
# Codeberg Pages serves that branch at https://<user>.codeberg.page/<repo>/
# (the wallet is a static site, so nothing else is needed).
#
#   scripts/deploy-pages.sh [remote]      (default remote: origin)
set -euo pipefail
cd "$(dirname "$0")/.."
remote="${1:-origin}"
url="$(git remote get-url "$remote")"
rev="$(git rev-parse --short HEAD)"

npm run build

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cp -r dist/. "$tmp"
cd "$tmp"
git init -q -b pages
git add -A
git -c user.name="${GIT_AUTHOR_NAME:-deploy}" -c user.email="${GIT_AUTHOR_EMAIL:-deploy@localhost}" \
  commit -qm "Deploy wallet build from $rev"
git push -f "$url" pages
echo "Published $rev to the pages branch of $remote"
