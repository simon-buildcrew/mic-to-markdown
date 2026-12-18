#!/bin/bash
# Sends one planned chunk live through the app's recovery (probes/recover.probe.ts). The Gemini key comes from
# the macOS keychain item "mic-to-markdown-gemini-probe" and is passed to the browser in an environment
# variable; it is never written to a file or printed.
#
#   PROBE_FIRST_CHUNK=<n> PROBE_MAX_AUDIO_MIN=<min> probes/recover.sh <audio.wav> <out-dir>
#
# Other settings: PROBE_CHUNK_SEC, PROBE_OVERLAP_SEC, PROBE_VOCABULARY (comma-separated).
set -euo pipefail
cd "$(dirname "$0")/.."
export PROBE_AUDIO="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
mkdir -p "$2"
export PROBE_OUT="$(cd "$2" && pwd)"
export PROBE_LIVE=1
GEMINI_PROBE_KEY="$(security find-generic-password -s mic-to-markdown-gemini-probe -w)"
export GEMINI_PROBE_KEY
npx pnpm@12.26.0 exec vitest run --config probes/vitest.probes.config.ts probes/recover.probe.ts
