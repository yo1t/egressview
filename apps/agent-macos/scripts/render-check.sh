#!/bin/bash
# Renders the agent's screens to PNG files, the way the released app draws them.
#
#   scripts/render-check.sh <output directory>
#
# SwiftUI and Swift Charts behave by the SDK an app says it was built with.
# `swift build` writes the minimum macOS version there, Xcode writes the SDK in
# use, so `swift run render-check` showed seven-day labels on a chart whose
# thirty labels overlapped in the released app (0.5.200).
set -euo pipefail

out=${1:?usage: render-check.sh <output directory>}
mkdir -p "$out"
out=$(cd "$out" && pwd)
# The tool reads the menu bar icons relative to this directory.
cd "$(dirname "$0")/.."

swift build --product render-check
bin=$(swift build --show-bin-path)
minimum=$(vtool -show-build "$bin/render-check" | awk '$1 == "minos" { print $2; exit }')
# Beside the original: the resource bundles are looked up next to the program.
vtool -set-build-version macos "$minimum" "$(xcrun --show-sdk-version)" -replace \
  -output "$bin/render-check-as-app" "$bin/render-check"
codesign --force --sign - "$bin/render-check-as-app"
"$bin/render-check-as-app" "$out"
