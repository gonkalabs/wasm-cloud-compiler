# CosmWasm remote compiler

Small HTTP service that compiles a single `lib.rs` CosmWasm contract to optimized WebAssembly. Used by the [Gonka Labs Contract Playground](https://gonkalabs.com/playground/).

## What it does

1. Accepts Rust source as JSON over HTTP.
2. Writes `src/lib.rs` and a fixed `Cargo.toml` (pinned CosmWasm-related dependencies).
3. Runs `cargo build --release --target wasm32-unknown-unknown`.
4. Runs `wasm-opt -Os` on the artifact.
5. Returns base64-encoded wasm, SHA-256 checksum, size, and tail of the build log.

The Docker image pre-builds a template crate so Cargo dependencies live in the image layer cache and typical compiles avoid hitting crates.io.

## Run with Docker

From the repository root (where `docker-compose.yml` lives):

```bash
docker compose build compiler
docker compose up -d compiler
```

Or build this directory only:

```bash
cd compiler
docker build -t cosmwasm-playground-compiler .
docker run --rm -p 8080:8080 cosmwasm-playground-compiler
```

## HTTP API

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | JSON `{"status":"ok"}` |
| `OPTIONS` | `*` | CORS preflight |
| `POST` | `/compile` | Body: JSON (see below) |

### `POST /compile` body

```json
{
  "source": "// full contents of src/lib.rs ...",
  "contract_name": "my_contract"
}
```

- `contract_name` is sanitized (alphanumeric + underscore, lowercased). It becomes the Cargo package name and must match the wasm output name Cargo produces for that package (same as a normal `cargo` project).
- Only `lib.rs` is user-controlled; `Cargo.toml` is generated server-side with fixed dependencies (see `server.py`).

### Success response (`200`)

```json
{
  "success": true,
  "wasm": "<base64>",
  "size": 123456,
  "checksum": "sha256:...",
  "compiler_output": "..."
}
```

`compiler_output` is the last 4000 characters of combined stdout/stderr.

### Error responses

- `400` - invalid JSON, empty source, compile failure, wasm missing, or wasm over size limit.
- `413` - request body over max source size.
- `429` - rate limit (per client IP).

Errors include `"success": false` and an `"error"` string (and may omit other fields).

## Limits (defaults)

Defined in `server.py` (change there if you self-host):

| Limit | Value |
|-------|--------|
| Max JSON body (source) | 512 KB |
| Max output wasm | 2 MB |
| Compile timeout | 90 s |
| Rate limit | 10 compilations / 60 s / IP |

## Environment

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8080` | Listen address is always `0.0.0.0` |

## JavaScript client (`compiler-client.js`)

ES module that wraps `fetch` for `/compile` and `/health`. Use it from a bundler, or load with `<script type="module">`.

```javascript
import { compile, healthCheck, createCompilerClient } from './compiler-client.js';

// Same-origin default base URL `/compiler` (or set globalThis.COMPILER_URL)
const ok = await healthCheck();
const result = await compile(source, 'my_contract');
if (result.success) {
  // result.wasm is Uint8Array, result.checksum, result.compilerOutput, result.size
}

// Custom host (e.g. local compiler on :8080)
const { compile: c } = createCompilerClient('http://localhost:8080');
```

The [playground](https://gonkalabs.com/playground/) serves this file as `/playground/compiler-client.js`: the root `Dockerfile` copies `compiler/compiler-client.js` into the static playground tree, and `docker-compose.dev.yml` bind-mounts the same path for local dev. You cannot serve the client under `/compiler/*` on the same site as the API if that path is reverse-proxied to this service only.

## In-browser simulator (`simulator.js`)

ES module that instantiates CosmWasm `.wasm` in the browser via `WebAssembly.instantiate` and mocks the `env` imports (`db_read`, `db_write`, region-based `allocate`/`deallocate`, stubs for crypto/BLS, etc.). Use it to run `instantiate` / `execute` / `query` against compiled wasm without a chain.

```javascript
import { loadWasm, simulateInstantiate, simulateQuery, getState, reset } from './simulator.js';

const wasmBytes = ...; // Uint8Array from compiler-client compile() result
await loadWasm(wasmBytes);
simulateInstantiate({});
const q = simulateQuery({}); // message shape depends on your contract
console.log(getState());
reset();
```

Requires a real browser (or another runtime with `WebAssembly` and `TextEncoder`). Not all on-chain behavior is replicated; `db_scan` / `db_next` paths are stubbed.

The playground serves this as `/playground/simulator.js` using the same Docker copy and dev bind-mount pattern as `compiler-client.js`.

## Files in this directory

| File | Role |
|------|------|
| `Dockerfile` | Rust toolchain, wasm target, binaryen, dependency warm-cache, Python runtime |
| `compile.sh` | `cargo build` + `wasm-opt` + checksum file |
| `server.py` | HTTP server, rate limit, temp project layout, JSON API |
| `compiler-client.js` | Browser/Node 18+ client for the HTTP API |
| `simulator.js` | In-browser CosmWasm wasm host (mock storage and env imports) |

## Security

**This service executes arbitrary Rust code through `cargo`/`rustc` on the host (inside the container).** Treat it as a build worker, not a static file server:

- Run in an isolated container with CPU/memory limits and no sensitive volumes.
- Put it behind your reverse proxy; add auth or stricter rate limits if exposed publicly.
- CORS is currently `*` for browser playground use; tighten if you expose the API elsewhere.

## License

Same as the parent repository (Gonka Labs).
