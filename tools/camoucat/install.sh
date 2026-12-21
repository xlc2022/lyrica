#!/bin/bash
# Install into the read-only sandbox tool prefix, independently of the
# daemon's npm prune. Publish a complete build or leave the old one in use.
set -euo pipefail
umask 022
cd "$(dirname "$0")"
lib=${1:-/opt/lyrica/tools}/lib
case $(uname -m) in
  x86_64) arch=x86_64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo "Camoucat needs Linux on amd64 or arm64" >&2; exit 1 ;;
esac
version=$(jq -r .version browser.json)
hash=$(jq -r --arg arch "$arch" '.[$arch]' browser.json)
build=$(sha256sum browser.json package.json package-lock.json install.sh | sha256sum | cut -c1-16)
name=camoucat-$arch-$build
mkdir -p "$lib"
stage=$(mktemp -d "$lib/.camoucat.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if [ ! -d "$lib/$name" ]; then
  file=camoucat-$version-lin.$arch.zip
  curl --fail --location --retry 3 "https://github.com/daijro/camoucat/releases/download/v$version/$file" -o "$stage/$file"
  echo "$hash  $stage/$file" | sha256sum -c -
  mkdir "$stage/app"
  cp package.json package-lock.json "$stage/app/"
  npm ci --prefix "$stage/app" --ignore-scripts --omit=dev --no-audit --no-fund
  unzip -q "$stage/$file" -d "$stage/app/browser"
  mkdir -p "$stage/app/browser/distribution"
  ln -s /run/lyrica/certs/policies.json "$stage/app/browser/distribution/policies.json"
  chmod -R a+rX "$stage/app"
  mv -T "$stage/app" "$lib/$name"
fi
ln -s "$name" "$stage/current"
mv -Tf "$stage/current" "$lib/camoucat"
