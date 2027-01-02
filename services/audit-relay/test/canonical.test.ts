import { describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../src/relay/canonical';

describe('canonicalJson', () => {
  it('sorts object keys at every depth', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: true, y: null }], c: 'x' } })).toBe(
      '{"a":{"c":"x","d":[2,{"y":null,"z":true}]},"b":1}'
    );
  });

  it('sorts keys by UTF-16 code unit order', () => {
    expect(canonicalJson({ a: 1, B: 2, ä: 3, Z: 4 })).toBe('{"B":2,"Z":4,"a":1,"ä":3}');
  });

  it('drops object members whose value is undefined', () => {
    expect(canonicalJson({ b: undefined, a: 1 })).toBe('{"a":1}');
    expect(canonicalJson({ nested: { b: undefined, a: 2 } })).toBe('{"nested":{"a":2}}');
  });

  it('preserves sparse array holes and rejects undefined array elements', () => {
    const sparse = new Array<number>(3);
    sparse[0] = 1;
    sparse[2] = 3;
    expect(canonicalJson(sparse)).toBe('[1,,3]');
    expect(canonicalJson(new Array(3))).toBe('[,,]');
    expect(() => canonicalJson([undefined])).toThrow(
      new TypeError('canonicalJson: unsupported value of type undefined')
    );
  });

  it('rejects values JSON could not represent with stable messages', () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(
      new TypeError('canonicalJson: non-finite number')
    );
    expect(() => canonicalJson(Number.POSITIVE_INFINITY)).toThrow(
      new TypeError('canonicalJson: non-finite number')
    );
    expect(() => canonicalJson(undefined)).toThrow(
      new TypeError('canonicalJson: unsupported value of type undefined')
    );
    expect(() => canonicalJson(() => 1)).toThrow(
      new TypeError('canonicalJson: unsupported value of type function')
    );
    expect(() => canonicalJson(Symbol('x'))).toThrow(
      new TypeError('canonicalJson: unsupported value of type symbol')
    );
    expect(() => canonicalJson(1n)).toThrow(
      new TypeError('canonicalJson: unsupported value of type bigint')
    );
  });

  it('uses one shared accumulator and a single final join', () => {
    const mapSpy = vi.spyOn(Array.prototype, 'map');
    const filterSpy = vi.spyOn(Array.prototype, 'filter');
    const joinSpy = vi.spyOn(Array.prototype, 'join');
    try {
      const result = canonicalJson({
        b: [1, { d: undefined, c: [true, null] }],
        a: { y: 'z', x: 2 },
      });
      expect(result).toBe('{"a":{"x":2,"y":"z"},"b":[1,{"c":[true,null]}]}');
      expect(mapSpy).not.toHaveBeenCalled();
      expect(filterSpy).not.toHaveBeenCalled();
      expect(joinSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
