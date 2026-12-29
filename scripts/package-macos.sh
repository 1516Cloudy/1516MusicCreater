#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm run desktop:build -- --target universal-apple-darwin --bundles app -- --locked
app='src-tauri/target/universal-apple-darwin/release/bundle/macos/1516音乐助手.app'
main="$app/Contents/MacOS/music1516-desktop"
lipo "$main" -verify_arch arm64 x86_64
codesign --verify --deep --strict "$app"
mkdir -p packages
out='packages/1516MusicCreater-macOS-universal'
ditto -c -k --sequesterRsrc --keepParent "$app" "$out.app.zip"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
ditto "$app" "$stage/1516音乐助手.app"
ln -s /Applications "$stage/Applications"
hdiutil create -volname '1516音乐助手' -srcfolder "$stage" -format UDZO -ov "$out.dmg"
hdiutil verify "$out.dmg"
shasum -a 256 "$out.app.zip" "$out.dmg"
