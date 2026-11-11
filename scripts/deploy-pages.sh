#!/usr/bin/env bash
# Publish the built wallet to the `pages` branch of a git remote.
# Codeberg Pages (git-pages) serves that branch at https://<user>.codeberg.page/<repo>/
# once the repository has a git-pages webhook (see README). The wallet is a
# static site, so nothing else is needed.
#
#   scripts/deploy-pages.sh [remote]      (default remote: origin)
set -euo pipefail
cd "$(dirname "$0")/.."
remote="${1:-origin}"
url="$(git remote get-url "$remote")"
rev="$(git rev-parse --short HEAD)"
repo="$(basename "${url%.git}")"
base="/$repo/"
[ "$repo" = pages ] && base="/"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# PAGES_BASE adds a _headers file with the site's security headers
node scripts/copy-assets.mjs
PAGES_BASE="$base" npx vite build --outDir "$tmp" --emptyOutDir
cd "$tmp"
git init -q -b pages
git add -A
git -c user.name="${GIT_AUTHOR_NAME:-deploy}" -c user.email="${GIT_AUTHOR_EMAIL:-deploy@localhost}" \
  commit -qm "Deploy wallet build from $rev"
git push -f "$url" pages
echo "Published $rev to the pages branch of $remote (site path $base)"
