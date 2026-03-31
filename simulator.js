/**
 * Browser-based CosmWasm contract simulator.
 *
 * Canonical copy for open source; the playground serves this file as
 * /playground/simulator.js (see root Dockerfile and docker-compose.dev.yml).
 *
 * Provides a mock VM that implements the CosmWasm host interface (db_read,
 * db_write, addr_validate, etc.) so compiled .wasm contracts can be
 * instantiated, executed, and queried entirely in the browser.
 */

const MOCK_SENDER = 'gonka1simulator000000000000000000000sender';
const MOCK_CONTRACT = 'gonka1simulator000000000000000contract';
const MOCK_BLOCK_HEIGHT = 12345;
const MOCK_BLOCK_TIME = Math.floor(Date.now() / 1000);
const MOCK_CHAIN_ID = 'gonka-mainnet';

class MockStorage {
  constructor() {
    this.data = new Map();
  }

  get(key) {
    return this.data.get(key) || null;
  }

  set(key, value) {
    this.data.set(key, value);
  }

  remove(key) {
    this.data.delete(key);
  }

  dump() {
    const out = {};
    for (const [k, v] of this.data) {
      try {
        out[k] = JSON.parse(new TextDecoder().decode(v));
      } catch {
        out[k] = `[${v.length} bytes]`;
      }
    }
    return out;
  }
}

// CosmWasm Region struct: { offset: u32, capacity: u32, length: u32 }
// Total 12 bytes, little-endian.
const REGION_SIZE = 12;

class SimulatorInstance {
  constructor(wasmBytes) {
    this.wasmBytes = wasmBytes;
    this.storage = new MockStorage();
    this.instance = null;
    this.memory = null;
    this.logs = [];
  }

  async init() {
    const importObject = this._buildImports();
    const result = await WebAssembly.instantiate(this.wasmBytes, importObject);
    this.instance = result.instance;
    this.memory = this.instance.exports.memory;
    this._log('info', 'WASM module loaded successfully');
    this._log('info', `Exports: ${Object.keys(this.instance.exports).join(', ')}`);
    return this;
  }

  instantiate(msg, sender = MOCK_SENDER, funds = []) {
    return this._callEntryPoint('instantiate', msg, sender, funds);
  }

  execute(msg, sender = MOCK_SENDER, funds = []) {
    return this._callEntryPoint('execute', msg, sender, funds);
  }

  query(msg) {
    return this._callQuery(msg);
  }

  getState() {
    return this.storage.dump();
  }

  getLogs() {
    return [...this.logs];
  }

  // ---- CosmWasm memory protocol ----

  _allocate(size) {
    const fn = this.instance.exports.allocate;
    if (!fn) throw new Error('Contract does not export "allocate"');
    return fn(size);
  }

  _deallocate(regionPtr) {
    const fn = this.instance.exports.deallocate;
    if (fn) fn(regionPtr);
  }

  _writeRegion(data) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const regionPtr = this._allocate(bytes.length);
    const dv = new DataView(this.memory.buffer);
    const offset = dv.getUint32(regionPtr, true);
    const capacity = dv.getUint32(regionPtr + 4, true);
    if (bytes.length > capacity) {
      throw new Error(`Data (${bytes.length}) exceeds allocated capacity (${capacity})`);
    }
    new Uint8Array(this.memory.buffer, offset, bytes.length).set(bytes);
    dv.setUint32(regionPtr + 8, bytes.length, true);
    return regionPtr;
  }

  _readRegion(regionPtr) {
    const dv = new DataView(this.memory.buffer);
    const offset = dv.getUint32(regionPtr, true);
    const length = dv.getUint32(regionPtr + 8, true);
    return new Uint8Array(this.memory.buffer, offset, length).slice();
  }

  _readRegionStr(regionPtr) {
    return new TextDecoder().decode(this._readRegion(regionPtr));
  }

  // ---- Entry point calls ----

  _callEntryPoint(name, msg, sender, funds) {
    const fn = this.instance.exports[name];
    if (!fn) throw new Error(`Contract does not export "${name}" entry point`);

    const envPtr = this._writeRegion(JSON.stringify(this._makeEnv()));
    const infoPtr = this._writeRegion(JSON.stringify(this._makeInfo(sender, funds)));
    const msgPtr = this._writeRegion(JSON.stringify(msg));

    this._log('dim', `Calling ${name}(${JSON.stringify(msg)})`);

    try {
      const resultPtr = fn(envPtr, infoPtr, msgPtr);
      return this._parseResult(name, resultPtr);
    } catch (err) {
      this._log('error', `${name} error: ${err.message}`);
      return { error: err.message };
    }
  }

  _callQuery(msg) {
    const fn = this.instance.exports.query;
    if (!fn) throw new Error('Contract does not export "query" entry point');

    const envPtr = this._writeRegion(JSON.stringify(this._makeEnv()));
    const msgPtr = this._writeRegion(JSON.stringify(msg));

    this._log('dim', `Querying: ${JSON.stringify(msg)}`);

    try {
      const resultPtr = fn(envPtr, msgPtr);
      const raw = this._readRegionStr(resultPtr);
      const parsed = JSON.parse(raw);

      if (parsed.ok) {
        let decoded;
        try { decoded = JSON.parse(atob(parsed.ok)); } catch { decoded = parsed.ok; }
        this._log('success', `Query result: ${JSON.stringify(decoded, null, 2)}`);
        return { ok: decoded };
      }
      const errMsg = parsed.error || parsed.err;
      this._log('error', `Query failed: ${typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg)}`);
      return { error: errMsg };
    } catch (err) {
      this._log('error', `Query error: ${err.message}`);
      return { error: err.message };
    }
  }

  _parseResult(name, resultPtr) {
    const raw = this._readRegionStr(resultPtr);
    const parsed = JSON.parse(raw);

    if (parsed.ok) {
      this._log('success', `${name} succeeded`);
      if (parsed.ok.attributes) {
        parsed.ok.attributes.forEach(a => this._log('info', `  attr: ${a.key} = ${a.value}`));
      }
      if (parsed.ok.messages?.length) {
        this._log('info', `  sub-messages: ${parsed.ok.messages.length}`);
      }
      return { ok: parsed.ok };
    }

    const errMsg = parsed.error || parsed.err;
    this._log('error', `${name} failed: ${typeof errMsg === 'string' ? errMsg : JSON.stringify(errMsg)}`);
    return { error: errMsg };
  }

  // ---- Mock environment ----

  _makeEnv() {
    return {
      block: {
        height: MOCK_BLOCK_HEIGHT,
        time: String(MOCK_BLOCK_TIME) + '000000000',
        chain_id: MOCK_CHAIN_ID,
      },
      transaction: null,
      contract: { address: MOCK_CONTRACT },
    };
  }

  _makeInfo(sender, funds) {
    return {
      sender,
      funds: funds.map(f => ({ denom: f.denom || 'ngonka', amount: String(f.amount || '0') })),
    };
  }

  // ---- Host function imports ----

  _buildImports() {
    const self = this;
    return {
      env: {
        db_read(keyPtr) {
          const key = self._readRegionStr(keyPtr);
          const val = self.storage.get(key);
          if (val === null) return 0;
          return self._writeRegion(val);
        },
        db_write(keyPtr, valuePtr) {
          const key = self._readRegionStr(keyPtr);
          const value = self._readRegion(valuePtr);
          self.storage.set(key, value);
        },
        db_remove(keyPtr) {
          const key = self._readRegionStr(keyPtr);
          self.storage.remove(key);
        },
        db_scan(_startPtr, _endPtr, _order) { return 0; },
        db_next(_iteratorId) { return 0; },
        db_next_key(_iteratorId) { return 0; },
        db_next_value(_iteratorId) { return 0; },
        addr_validate(addrPtr) {
          const addr = self._readRegionStr(addrPtr);
          if (addr.startsWith('gonka1')) return 0;
          return self._writeRegion('Invalid address prefix');
        },
        addr_canonicalize(humanPtr, canonPtr) {
          const human = self._readRegionStr(humanPtr);
          const canon = new TextEncoder().encode(human);
          const dv = new DataView(self.memory.buffer);
          const offset = dv.getUint32(canonPtr, true);
          const capacity = dv.getUint32(canonPtr + 4, true);
          if (canon.length <= capacity) {
            new Uint8Array(self.memory.buffer, offset, canon.length).set(canon);
            dv.setUint32(canonPtr + 8, canon.length, true);
          }
          return 0;
        },
        addr_humanize(canonPtr, humanPtr) {
          const canon = self._readRegionStr(canonPtr);
          const dv = new DataView(self.memory.buffer);
          const offset = dv.getUint32(humanPtr, true);
          const capacity = dv.getUint32(humanPtr + 4, true);
          const bytes = new TextEncoder().encode(canon);
          if (bytes.length <= capacity) {
            new Uint8Array(self.memory.buffer, offset, bytes.length).set(bytes);
            dv.setUint32(humanPtr + 8, bytes.length, true);
          }
          return 0;
        },
        secp256k1_verify(_hashPtr, _sigPtr, _pubkeyPtr) { return 0; },
        secp256k1_recover_pubkey(_hashPtr, _sigPtr, _recoveryParam) { return 0; },
        ed25519_verify(_msgPtr, _sigPtr, _pubkeyPtr) { return 0; },
        ed25519_batch_verify(_msgsPtr, _sigsPtr, _pubkeysPtr) { return 0; },
        bls12_381_aggregate_g1(_elementsPtr) { return 0; },
        bls12_381_aggregate_g2(_elementsPtr) { return 0; },
        bls12_381_pairing_equality(_a1, _a2, _b1, _b2) { return 0; },
        bls12_381_hash_to_g1(_msgPtr, _dstPtr) { return 0; },
        bls12_381_hash_to_g2(_msgPtr, _dstPtr) { return 0; },
        debug(msgPtr) {
          const msg = self._readRegionStr(msgPtr);
          self._log('dim', `[contract debug] ${msg}`);
        },
        query_chain(requestPtr) {
          return self._writeRegion(JSON.stringify({
            ok: btoa(JSON.stringify({ bank: { all_balances: { address: MOCK_SENDER, amount: [] } } }))
          }));
        },
        abort(msgPtr, filePtr, line, col) {
          let msg = 'unknown';
          try { msg = self._readRegionStr(msgPtr); } catch {}
          self._log('error', `WASM abort: ${msg} (line ${line}:${col})`);
        },
      },
    };
  }

  _log(level, message) {
    this.logs.push({ level, message, time: Date.now() });
  }
}

let currentSim = null;

export function isLoaded() {
  return currentSim !== null;
}

export async function loadWasm(wasmBytes) {
  currentSim = new SimulatorInstance(wasmBytes);
  await currentSim.init();
  return currentSim;
}

export function simulateInstantiate(msg, sender, funds) {
  if (!currentSim) throw new Error('No contract loaded');
  return currentSim.instantiate(msg, sender, funds);
}

export function simulateExecute(msg, sender, funds) {
  if (!currentSim) throw new Error('No contract loaded');
  return currentSim.execute(msg, sender, funds);
}

export function simulateQuery(msg) {
  if (!currentSim) throw new Error('No contract loaded');
  return currentSim.query(msg);
}

export function getState() {
  if (!currentSim) return {};
  return currentSim.getState();
}

export function getLogs() {
  if (!currentSim) return [];
  return currentSim.getLogs();
}

export function reset() {
  currentSim = null;
}
