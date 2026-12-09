// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Vector math for visual multi-vector retrieval (T8.3, ADR 0050): pooling,
 * MaxSim, and a compact float16 byte format for patch vectors.
 */

/** Mean of the rows, L2-normalised: the one vector a page (or query) is searched by. */
export function meanPool(rows: readonly (readonly number[])[]): number[] {
  const first = rows[0];
  if (first === undefined) return [];
  const dim = first.length;
  const out = new Array<number>(dim).fill(0);
  for (const row of rows) {
    for (let i = 0; i < dim; i++) out[i] = (out[i] as number) + (row[i] as number);
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) {
    out[i] = (out[i] as number) / rows.length;
    norm += (out[i] as number) ** 2;
  }
  norm = Math.sqrt(norm);
  return norm === 0 ? out : out.map((x) => x / norm);
}

export function dot(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] as number) * (b[i] as number);
  return s;
}

/**
 * Late-interaction score (ColBERT/ColPali): for every query token the best
 * matching patch, summed over the query tokens. 0 for an empty side.
 */
export function maxSim(
  queryTokens: readonly (readonly number[])[],
  patches: readonly (readonly number[])[],
): number {
  if (queryTokens.length === 0 || patches.length === 0) return 0;
  let total = 0;
  for (const q of queryTokens) {
    let best = -Infinity;
    for (const p of patches) {
      const s = dot(q, p);
      if (s > best) best = s;
    }
    total += best;
  }
  return total;
}

// ─── float16 byte format ─────────────────────────────────────────────────────

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** IEEE 754 binary32 -> binary16 bits (round to nearest even, overflow to Infinity). */
export function toHalf(value: number): number {
  f32[0] = value;
  const x = u32[0] as number;
  const sign = (x >>> 16) & 0x8000;
  let exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant !== 0 ? 0x200 : 0);
  exp = exp - 127 + 15;
  if (exp >= 0x1f) return sign | 0x7c00;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x800000) >>> (1 - exp);
    if (mant & 0x1000) mant += 0x2000;
    return sign | (mant >>> 13);
  }
  if (mant & 0x1000) {
    mant += 0x2000;
    if (mant & 0x800000) {
      mant = 0;
      exp += 1;
      if (exp >= 0x1f) return sign | 0x7c00;
    }
  }
  return sign | (exp << 10) | (mant >>> 13);
}

export function fromHalf(h: number): number {
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h >>> 10) & 0x1f;
  const mant = h & 0x3ff;
  if (exp === 0) return sign * mant * 2 ** -24;
  if (exp === 0x1f) return mant === 0 ? sign * Infinity : Number.NaN;
  return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

/** Packs patch rows as little-endian float16, row after row. */
export function packPatches(patches: readonly (readonly number[])[]): Buffer {
  const dim = patches[0]?.length ?? 0;
  const buf = Buffer.alloc(patches.length * dim * 2);
  let o = 0;
  for (const row of patches) {
    for (let i = 0; i < dim; i++) {
      buf.writeUInt16LE(toHalf(row[i] as number), o);
      o += 2;
    }
  }
  return buf;
}

export function unpackPatches(data: Buffer, dim: number): number[][] {
  if (dim <= 0 || data.length % (dim * 2) !== 0) {
    throw new Error("Patch data does not match the configured dimension");
  }
  const rows = data.length / (dim * 2);
  const out: number[][] = [];
  let o = 0;
  for (let r = 0; r < rows; r++) {
    const row = new Array<number>(dim);
    for (let i = 0; i < dim; i++) {
      row[i] = fromHalf(data.readUInt16LE(o));
      o += 2;
    }
    out.push(row);
  }
  return out;
}
