import { vi } from 'vitest';
import { LenientParseJSONResultsPlugin } from 'src/utils/sqlite-json-parse-plugin.js';

const transform = async (rows: unknown[]): Promise<unknown[]> => {
  const plugin = new LenientParseJSONResultsPlugin();
  const result = await plugin.transformResult({ result: { rows } } as never);
  return (result as { rows: unknown[] }).rows;
};

describe(LenientParseJSONResultsPlugin.name, () => {
  it('parses jsonb-shaped strings, including nested double-encoded values', async () => {
    const [row] = await transform([
      { id: 'x', metadata: '{"a":{"b":"[1,2]"},"c":true}', tags: '["a","b"]', n: 5, nil: null },
    ]);
    expect(row).toEqual({
      id: 'x',
      metadata: { a: { b: [1, 2] }, c: true },
      tags: ['a', 'b'],
      n: 5,
      nil: null,
    });
  });

  it('keeps JSON-lookalike plain text intact instead of throwing or spamming stacks', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const rows = await transform([
        { fileName: '{draft.jpg}' }, // braced at both ends but not JSON (the 12-16 boot-log noise)
        { fileName: '{draft.jpg}' }, // repeating value still round-trips untouched
        { deep: '{"k":"{broken json}"}' }, // invalid string nested in valid JSON stays a string
      ]);
      expect(rows[0]).toEqual({ fileName: '{draft.jpg}' });
      expect(rows[1]).toEqual({ fileName: '{draft.jpg}' });
      expect(rows[2]).toEqual({ deep: { k: '{broken json}' } });
      const warnings = warn.mock.calls.map((c) => String(c[0]));
      expect(warnings.length).toBeGreaterThan(0);
      expect(warnings.length).toBeLessThan(6); // deduplicated, unlike upstream's per-failure console.error dump
      expect(warnings[0]).toContain('keeping raw string');
    } finally {
      warn.mockRestore();
    }
  });

  it('passes non-plain objects (Date, Buffer) through untouched', async () => {
    const now = new Date('2026-12-16T20:00:00.000Z');
    const buf = Buffer.from('payload');
    const [row] = await transform([{ createdAt: now, blob: buf }]);
    const r = row as { createdAt: Date; blob: Buffer };
    expect(r.createdAt).toBeInstanceOf(Date);
    expect(r.createdAt.toISOString()).toBe('2026-12-16T20:00:00.000Z');
    expect(r.blob).toBeInstanceOf(Buffer);
  });

  it('skips prototype-pollution keys', async () => {
    const [row] = await transform([{ v: '{"__proto__":{"polluted":1},"ok":1}' }]);
    expect((row as Record<string, Record<string, unknown>>).v.ok).toBe(1);
    expect(Object.prototype.hasOwnProperty.call((row as Record<string, Record<string, unknown>>).v, '__proto__')).toBe(
      false,
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
