import { KyselyPlugin, PluginTransformResultArgs as TransformResultArgs } from 'kysely';

// Fork replacement for kysely's ParseJSONResultsPlugin. Same recursive
// heuristic (parse strings that look like JSON so jsonb-shaped TEXT columns
// round-trip), but the "false positive" path logs one compact WARN with the
// jsonPath and value prefix instead of dumping a bare console.error stack.
// Upstream's raw dump produced six alarming SyntaxError blocks in a boot log
// (2026-12-16) that were in fact fully handled: the raw string is kept.
const warned = new Set<string>();

const warnKeepRaw = (error: unknown, jsonPath: string, str: string): void => {
  const key = `${jsonPath}:${str.slice(0, 24)}`;
  if (warned.has(key)) {
    return;
  }
  warned.add(key);
  const message = error instanceof Error ? error.message : String(error);
  console.warn(
    `[ParseJSONResults] keeping raw string at ${jsonPath} (not JSON): ${message} value=${JSON.stringify(str.slice(0, 48))}${str.length > 48 ? '…' : ''}`,
  );
};

const maybeJson = (value: string): boolean =>
  (value.startsWith('{') && value.endsWith('}')) || (value.startsWith('[') && value.endsWith(']'));

const reviver = (key: string, value: unknown): unknown => {
  if (key === '__proto__') {
    return undefined;
  }
  if (key === 'constructor' && isPlainObject(value) && Object.hasOwn(value, 'prototype')) {
    delete (value as Record<string, unknown>).prototype;
  }
  return value;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  // kysely's check: only Object-constructed values are rebuilt; Date/Buffer/
  // class instances must pass through untouched (a rebuilt Date would lose
  // its value -- caught by medium activity/user specs on 2026-12-16).
  return typeof value === 'object' && value !== null && value.constructor === Object;
}

const parseString = (str: string, jsonPath: string): unknown => {
  if (!maybeJson(str)) {
    return str;
  }
  try {
    return parse(JSON.parse(str, reviver), jsonPath);
  } catch (error) {
    warnKeepRaw(error, jsonPath, str);
    return str;
  }
};

const parseArray = (arr: unknown[], jsonPath: string): unknown[] =>
  arr.map((item, i) => parse(item, `${jsonPath}[${i}]`));

const parseObject = (obj: Record<string, unknown>): Record<string, unknown> => {
  const target: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === '__proto__') {
      continue;
    }
    const parsed = parse(value, `$."${key}"`);
    if (key === 'constructor' && isPlainObject(parsed) && Object.hasOwn(parsed, 'prototype')) {
      delete parsed.prototype;
    }
    target[key] = parsed;
  }
  return target;
};

const parse = (value: unknown, jsonPath: string): unknown => {
  if (typeof value === 'string') {
    return parseString(value, jsonPath);
  }
  if (Array.isArray(value)) {
    return parseArray(value, jsonPath);
  }
  if (isPlainObject(value)) {
    return parseObject(value);
  }
  return value;
};

export class LenientParseJSONResultsPlugin implements KyselyPlugin {
  transformQuery<T>(args: { node: T }): T {
    return args.node;
  }

  transformResult<R>(args: TransformResultArgs): R {
    const result = args.result as { rows?: unknown[] };
    if (!Array.isArray(result.rows)) {
      return args.result as R;
    }
    return {
      ...result,
      rows: parseArray(result.rows, '$'),
    } as R;
  }
}
