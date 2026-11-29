type Needle = string | RegExp;

const matches = (text: string, needle: Needle): boolean => {
  if (typeof needle === 'string') {
    return text.includes(needle);
  }
  needle.lastIndex = 0;
  return needle.test(text);
};

const BOXED: ((this: unknown) => unknown)[] = [
  String.prototype.valueOf,
  Number.prototype.valueOf,
  Boolean.prototype.valueOf,
  BigInt.prototype.valueOf,
  Symbol.prototype.valueOf,
];

const FUNCTION_BUILTINS = new Set<PropertyKey>([
  'length',
  'name',
  'prototype',
  'arguments',
  'caller',
]);

const unbox = (node: object): unknown => {
  for (const unwrap of BOXED) {
    try {
      return unwrap.call(node);
    } catch {}
  }
  return undefined;
};

const readOwn = (node: object, key: PropertyKey): unknown => {
  try {
    return Reflect.get(node, key);
  } catch {
    return undefined;
  }
};

export function fieldsMatching(value: unknown, callerNeedle: Needle): string[] {
  const needle =
    typeof callerNeedle === 'string'
      ? callerNeedle
      : new RegExp(callerNeedle.source, callerNeedle.flags);
  if (matches('', needle)) {
    throw new Error('fieldsMatching: the needle matches every string');
  }
  const hits: string[] = [];
  const seen = new WeakSet<object>();
  const visit = (node: unknown, path: string): void => {
    if (typeof node === 'string') {
      if (matches(node, needle)) {
        hits.push(path);
      }
      return;
    }
    if (
      typeof node === 'number' ||
      typeof node === 'boolean' ||
      typeof node === 'bigint' ||
      typeof node === 'symbol'
    ) {
      visit(String(node), path);
      return;
    }
    if (
      !node ||
      (typeof node !== 'object' && typeof node !== 'function') ||
      seen.has(node)
    ) {
      return;
    }
    seen.add(node);
    const callable = typeof node === 'function';
    const primitive = unbox(node);
    visit(primitive, path);
    const characters =
      typeof primitive === 'string'
        ? (key: PropertyKey) =>
            key === 'length' ||
            (typeof key === 'string' &&
              Number.isInteger(Number(key)) &&
              Number(key) >= 0 &&
              String(Number(key)) === key &&
              Number(key) < primitive.length)
        : () => false;
    const errorFields =
      node instanceof Error ? ['name', 'message', 'stack'] : [];
    for (const key of errorFields) {
      visit(readOwn(node, key), `${path}.${key}`);
    }
    if (node instanceof Map) {
      let index = 0;
      for (const [k, v] of node) {
        visit(k, `${path}<${index}:key>`);
        visit(v, `${path}<${index}>`);
        index++;
      }
    }
    if (node instanceof Set) {
      for (const v of node) {
        visit(v, `${path}<item>`);
      }
    }
    for (const key of Reflect.ownKeys(node)) {
      if (
        errorFields.includes(key as string) ||
        characters(key) ||
        (callable && FUNCTION_BUILTINS.has(key))
      ) {
        continue;
      }
      const label = `${path}.${String(key)}`;
      visit(key, `${label}<key>`);
      visit(readOwn(node, key), label);
    }
  };
  visit(value, '$');
  return hits;
}
