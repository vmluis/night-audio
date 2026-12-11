/**
 * Deterministic random-number helpers. Nothing in this directory uses
 * `Math.random()`; every sample, every event placement and every level comes
 * from one of these seeded streams.
 */

/**
 * mulberry32: 32-bit state, one multiply-xorshift round per draw.
 *
 *   s += 0x6D2B79F5
 *   t  = imul(s ^ (s >>> 15), 1 | s)
 *   t += imul(t ^ (t >>> 7), 61 | t) ^ t
 *   out = (t ^ (t >>> 14)) / 2^32
 *
 * It is not cryptographic, it is fast, and it produces the same sequence on
 * every platform because all arithmetic is 32-bit integer arithmetic.
 */
export function seedRng(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * xorshift32 tuned for per-sample noise generation. Returns floats in [-1, 1)
 * so it can feed the DSP directly without an extra scaling multiply.
 */
export class XorShift32 {
  private state: number;

  constructor(seed: number) {
    const s = seed >>> 0;
    // xorshift must never be seeded with zero.
    this.state = s === 0 ? 0x9e3779b9 : s;
  }

  /** Raw 32-bit value. */
  nextUint(): number {
    let x = this.state;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    this.state = x;
    return x;
  }

  /** Uniform in [-1, 1). */
  next(): number {
    return this.nextUint() * 2.3283064365386963e-10 - 1;
  }

  /** Uniform in [0, 1). */
  next01(): number {
    return this.nextUint() * 2.3283064365386963e-10;
  }
}

/** 32-bit integer avalanche used to derive independent seeds. */
export function mix32(value: number): number {
  let x = (value ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x21f0aaad);
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97);
  return (x ^ (x >>> 15)) >>> 0;
}

/** Combine two seeds without the sequences collapsing to a short cycle. */
export function mixSeeds(a: number, b: number): number {
  return mix32((a >>> 0) ^ Math.imul((b >>> 0) + 0x9e3779b9, 0x85ebca6b));
}

/** Stable hash of a short string (event kind -> seed offset). */
export function hashString(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
