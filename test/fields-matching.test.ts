import { describe, expect, it } from 'vitest';
import { fieldsMatching } from './fields-matching';

describe('fieldsMatching', () => {
  it('a global regex checks every field on every call', () => {
    const needle = /marker/g;
    const value = { marker: 'marker' };
    const both = ['$.marker<key>', '$.marker'];
    expect(fieldsMatching(value, needle)).toEqual(both);
    expect(fieldsMatching(['marker'], needle)).toEqual(['$.0']);
  });

  it('matches boxed strings and numbers as whole values, without toString', () => {
    const boxed = Object.assign(new String('marker'), {
      toString: () => 'other',
    });
    expect(fieldsMatching({ value: boxed }, 'marker')).toContain('$.value');
    expect(fieldsMatching({ value: new Number(987654) }, '987654')).toEqual([
      '$.value',
    ]);
    expect(fieldsMatching({ value: 'marker' }, 'marker')).toEqual(['$.value']);
  });

  it.each([
    ['a string', 'm-true-403-7n', 'true'],
    ['a number', 403, '403'],
    ['a boolean', true, 'true'],
    ['a bigint', BigInt(7), '7'],
    ['a symbol', Symbol('marker'), 'marker'],
    ['a boxed string', new String('marker'), 'marker'],
    ['a boxed number', new Number(403), '403'],
    ['a boxed boolean', new Boolean(false), 'false'],
    ['a boxed bigint', Object(BigInt(7)), '7'],
    ['a boxed symbol', Object(Symbol('marker')), 'marker'],
  ])('matches %s as a whole value', (_name, value, needle) => {
    expect(fieldsMatching({ value }, needle)).toEqual(['$.value']);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('finds nothing in %s', (_name, value) => {
    expect(fieldsMatching({ value }, 'marker')).toEqual([]);
  });

  it('scans the own properties of a boxed value', () => {
    expect(
      fieldsMatching(
        { value: Object.assign(new String('ok'), { detail: 'marker' }) },
        'marker'
      )
    ).toEqual(['$.value.detail']);
    expect(
      fieldsMatching(
        { value: Object.assign(new String('ok'), { '01': 'marker' }) },
        'marker'
      )
    ).toEqual(['$.value.01']);
    expect(
      fieldsMatching(
        { value: Object.assign(new String('ok'), { '-1': 'marker' }) },
        'marker'
      )
    ).toEqual(['$.value.-1']);
    expect(
      fieldsMatching(
        { value: Object.assign(new Number(1), { detail: 'marker' }) },
        'marker'
      )
    ).toEqual(['$.value.detail']);
  });

  it('does not mutate the caller regex, even a frozen one', () => {
    const frozen = Object.freeze(/marker/g);
    expect(fieldsMatching({ value: 'marker' }, frozen)).toEqual(['$.value']);
    const needle = /marker/g;
    needle.lastIndex = 3;
    fieldsMatching({ value: 'marker' }, needle);
    expect(needle.lastIndex).toBe(3);
  });

  it('a sticky regex is tested from the start of each field', () => {
    expect(fieldsMatching({ marker: 'marker' }, /marker/y)).toEqual([
      '$.marker<key>',
      '$.marker',
    ]);
  });

  it.each([[''], [/(?:)/], [/x*/]])(
    'rejects a needle that matches every string: %s',
    (needle) => {
      expect(() => fieldsMatching({ a: 'b' }, needle)).toThrow();
    }
  );

  it('reports each Error field once, including inherited ones', () => {
    class MarkedError extends Error {}
    MarkedError.prototype.name = 'marker-name';
    const error = new MarkedError('marker');
    expect(fieldsMatching(error, 'marker')).toEqual([
      '$.name',
      '$.message',
      '$.stack',
    ]);
  });

  it('reads values behind getters', () => {
    const value = Object.defineProperty({}, 'secret', {
      get: () => 'marker',
      enumerable: false,
    });
    expect(fieldsMatching(value, 'marker')).toEqual(['$.secret']);
  });

  it('a throwing getter is skipped, not fatal', () => {
    const value = Object.defineProperty({ ok: 'marker' }, 'bad', {
      get: () => {
        throw new Error('trap');
      },
      enumerable: true,
    });
    expect(fieldsMatching(value, 'marker')).toEqual(['$.ok']);
  });

  it('a throwing Error field getter does not stop the other Error fields', () => {
    const error = new Error('marker in message');
    Object.defineProperty(error, 'name', {
      get: () => {
        throw new Error('trap');
      },
    });
    expect(fieldsMatching(error, 'marker')).toContain('$.message');
  });

  it('scans custom properties on a function, but not its built-in ones', () => {
    const callable = Object.assign(() => undefined, { detail: 'marker' });
    expect(fieldsMatching({ nested: callable }, 'marker')).toEqual([
      '$.nested.detail',
    ]);
    expect(fieldsMatching({ nested: callable }, 'length')).toEqual([]);
  });

  it('keeps non-enumerable custom function properties searchable', () => {
    const callable = Object.defineProperty(() => undefined, 'detail', {
      value: 'marker',
    });
    expect(fieldsMatching({ nested: callable }, 'marker')).toEqual([
      '$.nested.detail',
    ]);
  });

  it('checks symbol keys and values held under them', () => {
    const value = { [Symbol('marker')]: 1, [Symbol('k')]: 'marker' };
    expect(fieldsMatching(value, 'marker')).toEqual([
      '$.Symbol(marker)<key>',
      '$.Symbol(k)',
    ]);
  });

  it('labels Map values by entry index and still checks keys', () => {
    const key = Object.create(null);
    const value = new Map<unknown, unknown>([
      [key, 'marker'],
      ['marker key', 1],
    ]);
    expect(fieldsMatching(value, 'marker')).toEqual(['$<0>', '$<1:key>']);
  });
});
