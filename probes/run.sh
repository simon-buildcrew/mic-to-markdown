#!/bin/bash
# Runs one probe. The Gemini key comes from the macOS keychain item "mic-to-markdown-gemini-probe" and is
# passed to the browser in an environment variable; it is never written to a file or printed.
#
#   probes/run.sh <audio.wav> <out-dir> [live]
#
# Settings: PROBE_CHUNK_SEC, PROBE_OVERLAP_SEC, PROBE_FIRST_CHUNK, PROBE_MAX_CHUNKS, PROBE_MAX_AUDIO_MIN
# (required when live), PROBE_VOCABULARY (comma-separated), PROBE_MAX_ATTEMPTS (4; the app makes 20).
set -euo pipefail
cd "$(dirname "$0")/.."
export PROBE_AUDIO="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
mkdir -p "$2"
export PROBE_OUT="$(cd "$2" && pwd)"
if [ "${3:-}" = live ]; then
  export PROBE_LIVE=1
  GEMINI_PROBE_KEY="$(security find-generic-password -s mic-to-markdown-gemini-probe -w)"
  export GEMINI_PROBE_KEY
fi
npx pnpm@12.26.0 exec vitest run --config probes/vitest.probes.config.ts probes/transcribe.probe.ts
