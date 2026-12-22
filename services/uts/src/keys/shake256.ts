/**
 * FIPS 202 SHAKE256 extendable-output function (XOF), rate 136 bytes (capacity 512 bits).
 * Implemented directly because Cloudflare `workerd` does not expose `shake256` through
 * `node:crypto` or WebCrypto yet, while OIDC `at_hash` for `ML-DSA-87` requires SHAKE256
 * (OpenID Connect Token Hash Algorithms 1.0, Table 1).
 */

const RATE_BYTES = 136;
const MASK64 = 0xffffffffffffffffn;

const ROUND_CONSTANTS = [
  0x0000000000000001n,
  0x0000000000008082n,
  0x800000000000808an,
  0x8000000080008000n,
  0x000000000000808bn,
  0x0000000080000001n,
  0x8000000080008081n,
  0x8000000000008009n,
  0x000000000000008an,
  0x0000000000000088n,
  0x0000000080008009n,
  0x000000008000000an,
  0x000000008000808bn,
  0x800000000000008bn,
  0x8000000000008089n,
  0x8000000000008003n,
  0x8000000000008002n,
  0x8000000000000080n,
  0x000000000000800an,
  0x800000008000000an,
  0x8000000080008081n,
  0x8000000000008080n,
  0x0000000080000001n,
  0x8000000080008008n,
] as const;

const PI_LANES = [
  10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
] as const;

const RHO_OFFSETS = [
  1n,
  3n,
  6n,
  10n,
  15n,
  21n,
  28n,
  36n,
  45n,
  55n,
  2n,
  14n,
  27n,
  41n,
  56n,
  8n,
  25n,
  43n,
  62n,
  18n,
  39n,
  61n,
  20n,
  44n,
] as const;

function rotl64(value: bigint, shift: bigint): bigint {
  return ((value << shift) | (value >> (64n - shift))) & MASK64;
}

function keccakF1600(state: BigUint64Array): void {
  const c = new BigUint64Array(5);
  const b = new BigUint64Array(5);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) {
      c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    }
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl64(c[(x + 1) % 5], 1n);
      for (let y = 0; y < 25; y += 5) {
        state[y + x] ^= d;
      }
    }
    let current = state[1];
    for (let i = 0; i < 24; i++) {
      const target = PI_LANES[i];
      const next = state[target];
      state[target] = rotl64(current, RHO_OFFSETS[i]);
      current = next;
    }
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) b[x] = state[y + x];
      for (let x = 0; x < 5; x++) {
        state[y + x] = b[x] ^ (~b[(x + 1) % 5] & b[(x + 2) % 5]);
      }
    }
    state[0] ^= ROUND_CONSTANTS[round];
  }
}

function xorBlock(state: BigUint64Array, block: Uint8Array, offset: number): void {
  const view = new DataView(block.buffer, block.byteOffset + offset, RATE_BYTES);
  for (let lane = 0; lane < RATE_BYTES / 8; lane++) {
    state[lane] ^= view.getBigUint64(lane * 8, true);
  }
}

/** Computes `SHAKE256(input)` of `outputBytes` bytes (FIPS 202 §6.2). */
export function shake256(input: Uint8Array, outputBytes: number): Uint8Array {
  if (!Number.isInteger(outputBytes) || outputBytes < 0) {
    throw new RangeError('outputBytes must be a non-negative integer');
  }
  const state = new BigUint64Array(25);
  let offset = 0;
  while (offset + RATE_BYTES <= input.length) {
    xorBlock(state, input, offset);
    keccakF1600(state);
    offset += RATE_BYTES;
  }
  const tail = new Uint8Array(RATE_BYTES);
  const remaining = input.length - offset;
  if (remaining > 0) tail.set(input.subarray(offset), 0);
  tail[remaining] ^= 0x1f;
  tail[RATE_BYTES - 1] ^= 0x80;
  xorBlock(state, tail, 0);
  keccakF1600(state);

  const output = new Uint8Array(outputBytes);
  const laneBytes = new Uint8Array(RATE_BYTES);
  const laneView = new DataView(laneBytes.buffer);
  let written = 0;
  while (written < outputBytes) {
    for (let lane = 0; lane < RATE_BYTES / 8; lane++) {
      laneView.setBigUint64(lane * 8, state[lane], true);
    }
    const take = Math.min(RATE_BYTES, outputBytes - written);
    output.set(laneBytes.subarray(0, take), written);
    written += take;
    if (written < outputBytes) keccakF1600(state);
  }
  return output;
}
