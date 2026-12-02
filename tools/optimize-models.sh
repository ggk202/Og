#!/bin/bash
# Compresses models in place: Draco geometry, then WebP textures. Usage: tools/optimize-models.sh models/*.glb
# Safe to re-run: already-compressed primitives and WebP images are left alone.
set -e
here=$(dirname "$0")
for f in "$@"; do
  t=$(mktemp --suffix=.glb)
  node "$here/glb-draco.cjs" "$f" "$t"
  python3 "$here/glb-webp.py" "$t" "$f"
  rm -f "$t"
done
