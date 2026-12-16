import { MAX_BIND_VARIABLES, chunkByBindLimit } from 'src/utils/database.js';

describe(chunkByBindLimit.name, () => {
  const row12 = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`c${i}`, i]));

  it('chunks a 10k-row, 12-column batch under the measured 32,766-variable ceiling', () => {
    const chunks = chunkByBindLimit(Array.from({ length: 10_000 }, () => ({ ...row12 })));
    expect(chunks.length).toBe(Math.ceil(10_000 / 2730)); // floor(32766/12) = 2730 rows max
    expect(chunks.every((c) => c.length * 12 <= MAX_BIND_VARIABLES)).toBe(true);
    expect(chunks.reduce((n, c) => n + c.length, 0)).toBe(10_000);
    expect(chunks.at(-1)).toHaveLength(10_000 % 2730);
  });

  it('sizes by the widest row, not the first one', () => {
    const rows = [{ a: 1 }, { a: 1, b: 2, c: 3, d: 4, e: 5 }];
    const chunks = chunkByBindLimit(rows, 10);
    expect(chunks.map((c) => c.length)).toEqual([2]); // floor(10/5)=2 rows per chunk
  });

  it('passes small batches through as a single chunk and handles empties', () => {
    expect(chunkByBindLimit([])).toEqual([]);
    expect(chunkByBindLimit([{ a: 1 }])).toEqual([[{ a: 1 }]]);
  });

  it('never produces an empty or zero-size chunk even for ultra-wide rows', () => {
    const wide = Object.fromEntries(Array.from({ length: MAX_BIND_VARIABLES * 2 }, (_, i) => [`c${i}`, i]));
    const chunks = chunkByBindLimit([wide, wide]);
    expect(chunks).toHaveLength(2);
    expect(chunks.every((c) => c.length === 1)).toBe(true);
  });
});
