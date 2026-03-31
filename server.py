import http.server
import json
import os
import shutil
import subprocess
import tempfile
import base64
import hashlib
import time
import threading
from pathlib import Path

PORT = int(os.environ.get("PORT", 8080))
MAX_SOURCE_SIZE = 512 * 1024  # 512KB
MAX_WASM_SIZE = 2 * 1024 * 1024  # 2MB
COMPILE_TIMEOUT = 90  # seconds
RATE_LIMIT_WINDOW = 60  # seconds
RATE_LIMIT_MAX = 10  # max compilations per window per IP
TEMPLATE_DIR = Path("/opt/template")

rate_limits = {}
rate_lock = threading.Lock()


def check_rate_limit(ip):
    now = time.time()
    with rate_lock:
        if ip in rate_limits:
            rate_limits[ip] = [t for t in rate_limits[ip] if now - t < RATE_LIMIT_WINDOW]
        else:
            rate_limits[ip] = []
        if len(rate_limits[ip]) >= RATE_LIMIT_MAX:
            return False
        rate_limits[ip].append(now)
        return True


CARGO_TOML_TEMPLATE = """[package]
name = "{name}"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib", "rlib"]

[dependencies]
cosmwasm-std = {{ version = "2.2", features = ["staking"] }}
cosmwasm-schema = "2.2"
schemars = "0.8"
serde = {{ version = "1.0", default-features = false, features = ["derive"] }}
thiserror = "2"
cw-storage-plus = "2.0"
cw2 = "2.0"

[profile.release]
opt-level = "s"
debug = false
rpath = false
lto = true
debug-assertions = false
codegen-units = 1
panic = "abort"
incremental = false
overflow-checks = true
"""


class CompileHandler(http.server.BaseHTTPRequestHandler):
    def do_OPTIONS(self):
        self.send_response(200)
        self._cors_headers()
        self.end_headers()

    def do_GET(self):
        if self.path == "/health":
            self._json_response(200, {"status": "ok"})
            return
        self.send_error(404)

    def do_POST(self):
        if self.path != "/compile":
            self.send_error(404)
            return

        client_ip = self.client_address[0]
        if not check_rate_limit(client_ip):
            self._json_response(429, {
                "success": False,
                "error": "Rate limit exceeded. Max 10 compilations per minute."
            })
            return

        content_length = int(self.headers.get("Content-Length", 0))
        if content_length > MAX_SOURCE_SIZE:
            self._json_response(413, {
                "success": False,
                "error": f"Source too large. Max {MAX_SOURCE_SIZE // 1024}KB."
            })
            return

        body = self.rfile.read(content_length)
        try:
            data = json.loads(body)
        except json.JSONDecodeError:
            self._json_response(400, {"success": False, "error": "Invalid JSON"})
            return

        source = data.get("source", "")
        contract_name = data.get("contract_name", "contract")

        contract_name = "".join(
            c if c.isalnum() or c == "_" else "_" for c in contract_name
        ).lower().strip("_") or "contract"

        if not source.strip():
            self._json_response(400, {"success": False, "error": "Empty source code"})
            return

        tmpdir = tempfile.mkdtemp(prefix="cw_compile_")
        try:
            result = self._compile(tmpdir, source, contract_name)
            self._json_response(200 if result["success"] else 400, result)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def _compile(self, tmpdir, source, contract_name):
        project_dir = os.path.join(tmpdir, "project")
        src_dir = os.path.join(project_dir, "src")
        output_dir = os.path.join(tmpdir, "output")
        os.makedirs(src_dir)
        os.makedirs(output_dir)

        with open(os.path.join(src_dir, "lib.rs"), "w") as f:
            f.write(source)

        with open(os.path.join(project_dir, "Cargo.toml"), "w") as f:
            f.write(CARGO_TOML_TEMPLATE.format(name=contract_name))

        try:
            proc = subprocess.run(
                ["bash", "/opt/compile.sh", project_dir, contract_name, output_dir],
                capture_output=True,
                text=True,
                timeout=COMPILE_TIMEOUT,
                env={
                    **os.environ,
                    "CARGO_TARGET_DIR": os.path.join(project_dir, "target"),
                },
                cwd=project_dir,
            )
        except subprocess.TimeoutExpired:
            return {"success": False, "error": "Compilation timed out (90s limit)"}

        if proc.returncode != 0:
            error_output = proc.stderr or proc.stdout or "Unknown compilation error"
            lines = error_output.strip().split("\n")
            if len(lines) > 80:
                lines = lines[:20] + ["... (truncated) ..."] + lines[-40:]
            return {"success": False, "error": "\n".join(lines)}

        wasm_path = os.path.join(output_dir, f"{contract_name}.wasm")
        if not os.path.exists(wasm_path):
            return {
                "success": False,
                "error": "Compilation succeeded but .wasm file not found. Check contract name matches lib crate name.",
            }

        wasm_size = os.path.getsize(wasm_path)
        if wasm_size > MAX_WASM_SIZE:
            return {
                "success": False,
                "error": f"Compiled WASM too large ({wasm_size} bytes). Max {MAX_WASM_SIZE // 1024}KB.",
            }

        with open(wasm_path, "rb") as f:
            wasm_bytes = f.read()

        checksum = hashlib.sha256(wasm_bytes).hexdigest()

        build_log = (proc.stdout or "") + (proc.stderr or "")

        return {
            "success": True,
            "wasm": base64.b64encode(wasm_bytes).decode(),
            "size": wasm_size,
            "checksum": f"sha256:{checksum}",
            "compiler_output": build_log[-4000:],
        }

    def _json_response(self, code, data):
        body = json.dumps(data).encode()
        self.send_response(code)
        self._cors_headers()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def log_message(self, format, *args):
        print(f"[{time.strftime('%H:%M:%S')}] {args[0]}" if args else "")


if __name__ == "__main__":
    server = http.server.HTTPServer(("0.0.0.0", PORT), CompileHandler)
    print(f"Compiler service listening on :{PORT}")
    server.serve_forever()
