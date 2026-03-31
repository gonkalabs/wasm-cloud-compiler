#!/bin/bash
set -e

SOURCE_DIR="$1"
CONTRACT_NAME="$2"
OUTPUT_DIR="$3"

if [ -z "$SOURCE_DIR" ] || [ -z "$CONTRACT_NAME" ] || [ -z "$OUTPUT_DIR" ]; then
  echo "Usage: compile.sh <source_dir> <contract_name> <output_dir>" >&2
  exit 1
fi

cd "$SOURCE_DIR"

RUSTFLAGS='-C link-arg=-s' cargo build \
  --release \
  --target wasm32-unknown-unknown \
  2>&1

WASM_FILE="target/wasm32-unknown-unknown/release/${CONTRACT_NAME}.wasm"

if [ ! -f "$WASM_FILE" ]; then
  echo "ERROR: Compiled wasm not found at $WASM_FILE" >&2
  ls -la target/wasm32-unknown-unknown/release/*.wasm 2>/dev/null >&2 || true
  exit 1
fi

wasm-opt -Os "$WASM_FILE" -o "${OUTPUT_DIR}/${CONTRACT_NAME}.wasm"

sha256sum "${OUTPUT_DIR}/${CONTRACT_NAME}.wasm" | awk '{print $1}' > "${OUTPUT_DIR}/${CONTRACT_NAME}.sha256"

echo "OK"
