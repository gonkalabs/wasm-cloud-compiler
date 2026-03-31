FROM rust:1.85-slim

RUN apt-get update && apt-get install -y \
    python3 \
    pkg-config \
    libssl-dev \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Install a recent binaryen (Debian's is too old for sign-extension opcodes)
RUN ARCH=$(dpkg --print-architecture) && \
    if [ "$ARCH" = "arm64" ]; then BIN_ARCH="aarch64"; else BIN_ARCH="x86_64"; fi && \
    curl -fsSL "https://github.com/WebAssembly/binaryen/releases/download/version_121/binaryen-version_121-${BIN_ARCH}-linux.tar.gz" \
    | tar -xz -C /usr/local --strip-components=1

RUN rustup target add wasm32-unknown-unknown

WORKDIR /opt/template

# Create a template project and build it to cache all dependencies in CARGO_HOME
RUN mkdir -p src && \
    printf '[package]\nname = "template"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\ncrate-type = ["cdylib", "rlib"]\n\n[dependencies]\ncosmwasm-std = { version = "2.2", features = ["staking"] }\ncosmwasm-schema = "2.2"\nschemars = "0.8"\nserde = { version = "1.0", default-features = false, features = ["derive"] }\nthiserror = "2"\ncw-storage-plus = "2.0"\ncw2 = "2.0"\n\n[profile.release]\nopt-level = "s"\ndebug = false\nrpath = false\nlto = true\ndebug-assertions = false\ncodegen-units = 1\npanic = "abort"\nincremental = false\noverflow-checks = true\n' > Cargo.toml && \
    printf 'use cosmwasm_std::{entry_point, DepsMut, Env, MessageInfo, Response, StdResult, Binary, Deps, to_json_binary, Empty};\nuse serde::{Deserialize, Serialize};\nuse cw_storage_plus::Item;\n\n#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]\npub struct State { pub count: i32 }\n\nconst STATE: Item<State> = Item::new("state");\n\n#[entry_point]\npub fn instantiate(deps: DepsMut, _env: Env, _info: MessageInfo, _msg: Empty) -> StdResult<Response> {\n    STATE.save(deps.storage, &State { count: 0 })?;\n    Ok(Response::new())\n}\n\n#[entry_point]\npub fn execute(deps: DepsMut, _env: Env, _info: MessageInfo, _msg: Empty) -> StdResult<Response> {\n    STATE.update(deps.storage, |mut s| -> StdResult<_> { s.count += 1; Ok(s) })?;\n    Ok(Response::new())\n}\n\n#[entry_point]\npub fn query(deps: Deps, _env: Env, _msg: Empty) -> StdResult<Binary> {\n    let state = STATE.load(deps.storage)?;\n    to_json_binary(&state)\n}\n' > src/lib.rs && \
    RUSTFLAGS='-C link-arg=-s' cargo build --release --target wasm32-unknown-unknown && \
    rm -rf target src

COPY compile.sh /opt/compile.sh
COPY server.py /opt/server.py
RUN chmod +x /opt/compile.sh

EXPOSE 8080

CMD ["python3", "/opt/server.py"]
