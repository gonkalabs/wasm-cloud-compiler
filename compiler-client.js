/**
 * Browser-oriented client for the CosmWasm remote compiler HTTP API.
 * Works in modern browsers and in Node 18+ (native fetch + Buffer for base64 wasm).
 *
 * Default base URL is `/compiler` (same-origin reverse proxy). Override with
 * `globalThis.COMPILER_URL` or `createCompilerClient('https://host/compiler')`.
 */

/**
 * @param {string} baseUrl - API root without trailing slash (e.g. `/compiler`)
 * @returns {{ compile: Function, healthCheck: Function }}
 */
export function createCompilerClient(baseUrl) {
  const root = (baseUrl || '/compiler').replace(/\/$/, '');

  function wasmFromBase64(b64) {
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return new Uint8Array(Buffer.from(b64, 'base64'));
    }
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function compile(source, contractName = 'contract') {
    const sanitized = String(contractName).replace(/[^a-z0-9_]/gi, '_').toLowerCase() || 'contract';

    const resp = await fetch(`${root}/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, contract_name: sanitized }),
    });

    const data = await resp.json();

    if (!data.success) {
      return {
        success: false,
        error: data.error || 'Unknown compilation error',
      };
    }

    return {
      success: true,
      wasm: wasmFromBase64(data.wasm),
      size: data.size,
      checksum: data.checksum,
      compilerOutput: data.compiler_output || '',
    };
  }

  async function healthCheck() {
    try {
      const signal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(5000)
          : undefined;
      const resp = await fetch(`${root}/health`, signal ? { signal } : {});
      const data = await resp.json();
      return data.status === 'ok';
    } catch {
      return false;
    }
  }

  return { compile, healthCheck };
}

const _defaultBase =
  typeof globalThis !== 'undefined' && globalThis.COMPILER_URL
    ? globalThis.COMPILER_URL
    : '/compiler';

const _default = createCompilerClient(_defaultBase);

/** @param {string} source @param {string} [contractName] */
export const compile = (source, contractName) => _default.compile(source, contractName);

export const healthCheck = () => _default.healthCheck();
