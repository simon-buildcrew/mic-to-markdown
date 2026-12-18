#!/bin/bash
# Transcribes one AMI meeting at several chunk overlaps and copies the compact records into the repository.
#
#   probes/sweep.sh <meeting.Array1-01.wav> <raw out dir> <record dir> [overlap seconds...]
#
# Each overlap is one live run of probes/run.sh into <raw out dir>/<meeting>-ov<N>; its compact records go to
# <record dir>/<meeting>-ov<N>. A run whose records already exist is skipped, so a sweep stopped by a rate limit
# can be started again. Default overlaps: 8 30 60 90 120.
set -euo pipefail
cd "$(dirname "$0")/.."
wav="$1"; raw="$2"; dest="$3"; shift 3
overlaps=("${@:-8 30 60 90 120}")
meeting="$(basename "$wav" | cut -d. -f1)"
for ov in ${overlaps[@]}; do
  run="$meeting-ov$ov"
  if [ -f "$dest/$run/run.json" ]; then echo "$run: records exist, skipped"; continue; fi
  # At most 60 minutes of audio per run: AMI meetings here are under 50 minutes, plus one overlap per chunk.
  PROBE_OVERLAP_SEC=$ov PROBE_MAX_CHUNKS=10 PROBE_MAX_AUDIO_MIN=60 probes/run.sh "$wav" "$raw/$run" live
  python3 probes/compact_records.py "$raw/$run" "$dest/$run"
  echo "$run: done"
done
