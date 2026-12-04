import { defaultStackParser } from '@sentry/browser';
import * as Sentry from '@sentry/nextjs';
import { AxiosError, AxiosHeaders } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fieldsMatching } from '@/test/fields-matching';
import {
  configureLogger,
  isExpectedFailure,
  isLoggerConsoleCall,
  LOG_MESSAGES,
  type LogContext,
  logger,
} from './logger';
import { beforeSend } from './sentry-scrub';

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
  getClient: vi.fn(() => ({})),
}));

const sentry = vi.mocked(Sentry);

let spies: Record<
  'debug' | 'info' | 'warn' | 'error',
  ReturnType<typeof vi.spyOn>
>;

beforeEach(() => {
  vi.resetAllMocks();
  sentry.getClient.mockReturnValue({} as never);
  spies = {
    debug: vi.spyOn(console, 'debug').mockImplementation(() => {}),
    info: vi.spyOn(console, 'info').mockImplementation(() => {}),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  };
  configureLogger({ environment: 'development' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  configureLogger({ environment: undefined });
});

const sinks = () => [
  spies.debug.mock.calls,
  spies.info.mock.calls,
  spies.warn.mock.calls,
  spies.error.mock.calls,
  sentry.addBreadcrumb.mock.calls,
  sentry.captureException.mock.calls,
  sentry.captureMessage.mock.calls,
];

const exception = (call = 0) =>
  sentry.captureException.mock.calls[call][0] as Error &
    Record<string, unknown>;

type Hint = {
  tags: Record<string, string>;
  extra: Record<string, unknown>;
  contexts: Record<string, Record<string, unknown>>;
  fingerprint: string[];
};
const exceptionHint = (call = 0) =>
  sentry.captureException.mock.calls[call][1] as Hint;

const makeAxiosError = (
  status: number,
  url = '/stories/9f1c2d3e-aaaa-bbbb-cccc-1234567890ab/audio?token=qsecret'
) =>
  new AxiosError(
    `Request failed with status code ${status}`,
    'ERR_BAD_RESPONSE',
    {
      url,
      method: 'get',
      baseURL: 'https://api.example.com',
      headers: new AxiosHeaders({ Authorization: 'Bearer hdrsecret' }),
      data: JSON.stringify({ password: 'bodysecret' }),
    } as never,
    {},
    {
      status,
      statusText: 'x',
      headers: {},
      config: {} as never,
      data: { email: 'leak@example.com' },
    }
  );

const APP = window.location.origin;
const USERINFO_APP = APP.replace('://', '://user:pw@');

const networkError = (url = '/kids/7') =>
  new AxiosError('Network Error', 'ERR_NETWORK', {
    url,
    method: 'get',
    headers: new AxiosHeaders(),
  } as never);

describe('level routing', () => {
  it('debug/info print in development and do not touch Sentry', () => {
    logger.debug('Failed to fetch kids');
    logger.info('Failed to fetch kids');
    expect(spies.debug).toHaveBeenCalledOnce();
    expect(spies.info).toHaveBeenCalledOnce();
    expect(sentry.addBreadcrumb).not.toHaveBeenCalled();
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it('debug/info are silent in production and read nothing', () => {
    configureLogger({ environment: 'production' });
    const read = vi.fn(() => 200);
    const context = {};
    Object.defineProperty(context, 'status', { get: read, enumerable: true });
    logger.debug('Failed to fetch kids', context);
    logger.info('Failed to fetch kids', context);
    expect(read).not.toHaveBeenCalled();
    expect(spies.debug).not.toHaveBeenCalled();
    expect(spies.info).not.toHaveBeenCalled();
    expect(sentry.addBreadcrumb).not.toHaveBeenCalled();
  });

  it('treats an unrecognised NODE_ENV as production', () => {
    configureLogger({ environment: undefined });
    vi.stubEnv('NODE_ENV', 'staging');
    try {
      logger.info('Failed to fetch kids');
      expect(spies.info).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('warn is a breadcrumb only, never an issue', () => {
    logger.warn('Failed to fetch kids', { status: 404 });
    expect(spies.warn).toHaveBeenCalledOnce();
    expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        message: 'Failed to fetch kids',
        data: { details: [{ status: 404 }] },
      })
    );
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('error with an Error captures the exception with tags and context', () => {
    logger.error('Failed to fetch kids', new Error('boom'), {
      tags: { route: '/auth/kids' },
      context: { status: 500, durationMs: 12 },
    });
    expect(spies.error).toHaveBeenCalledOnce();
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(exception().message).toBe('Failed to fetch kids');
    expect(exceptionHint().tags).toEqual({ route: '/auth/kids' });
    expect(exceptionHint().extra).toEqual({
      status: 500,
      durationMs: 12,
      logMessage: 'Failed to fetch kids',
      details: { name: 'Error', message: '[omitted]' },
    });
  });

  it('error without an Error captures a message', () => {
    logger.error('Failed to fetch kids');
    expect(sentry.captureMessage).toHaveBeenCalledWith(
      'Failed to fetch kids',
      expect.objectContaining({ level: 'error' })
    );
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it('logger.error leaves its own error-level breadcrumb', () => {
    logger.error('Failed to fetch kids', new Error('e'));
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'error',
        message: 'Failed to fetch kids',
      })
    );
  });

  it('is silent on the console in the test environment', () => {
    configureLogger({ environment: 'test' });
    logger.warn('Failed to fetch kids');
    logger.error('Failed to fetch kids', new Error('e'));
    expect(spies.warn).not.toHaveBeenCalled();
    expect(spies.error).not.toHaveBeenCalled();
  });
});

describe('messages come from a fixed list', () => {
  it('forwards a listed message unchanged', () => {
    for (const message of LOG_MESSAGES) {
      logger.warn(message);
    }
    expect(
      sentry.addBreadcrumb.mock.calls.map(
        ([crumb]) => (crumb as { message: string }).message
      )
    ).toEqual([...LOG_MESSAGES]);
  });

  it('replaces any other message, whatever it contains', () => {
    logger.error('fail Bearer abc.def.ghi for me@x.io' as never);
    logger.warn('x ?password=hunter2' as never);
    logger.info(987654 as never);
    expect(sentry.captureMessage.mock.calls[0][0]).toBe('[unlisted message]');
    expect(fieldsMatching(sinks(), /abc\.def|me@x|hunter2|987654/)).toEqual([]);
  });

  it('a message object with a hostile toString is not read', () => {
    const stringify = vi.fn(() => 'Kq7Lm');
    logger.error({ toString: stringify } as never);
    expect(stringify).not.toHaveBeenCalled();
    expect(sentry.captureMessage.mock.calls[0][0]).toBe('[unlisted message]');
  });
});

describe('caller context: only allow-listed keys and shapes pass', () => {
  const extraFor = (context: unknown) => {
    sentry.captureMessage.mockClear();
    logger.error('Failed to fetch kids', undefined, {
      context: context as LogContext,
    });
    const { extra } = sentry.captureMessage.mock.calls[0][1] as Hint;
    const { logMessage: _, ...rest } = extra;
    return rest;
  };
  const consoleContext = (context: unknown) => {
    spies.warn.mockClear();
    logger.warn('Failed to fetch kids', context as LogContext);
    return spies.warn.mock.calls[0].at(-1);
  };

  it('keeps every allow-listed key with a valid value', () => {
    expect(
      extraFor({
        route: '/api/v1/stories/9f1c2d3e/audio?token=Kq7Lm#t=Kq7Lm',
        method: 'post',
        status: 503,
        errorCode: 'ERR_NETWORK',
        durationMs: 1250.5,
        requestId: '9f1c2d3e-aaaa-4bbb-8ccc-1234567890ab',
        attempt: 2,
      })
    ).toEqual({
      route: '/api/v1/stories/:id/audio',
      method: 'POST',
      status: 503,
      errorCode: 'ERR_NETWORK',
      durationMs: 1250.5,
      attempt: 2,
    });
  });

  it('rejects an oversized method without upper-casing it', () => {
    const upper = vi.spyOn(String.prototype, 'toUpperCase');
    expect(extraFor({ method: 'g'.repeat(1_000_000) })).toEqual({
      method: '[REDACTED]',
    });
    expect(
      upper.mock.contexts.filter((text) => String(text).length > 7)
    ).toEqual([]);
  });

  it('applies the URL budget before looking at the text', () => {
    expect(extraFor({ route: `${' '.repeat(4_000)}/kids/7` })).toEqual({
      route: '[REDACTED]',
    });
  });

  it('keeps a valid requestId on the console only', () => {
    const requestId = '9f1c2d3e-aaaa-4bbb-8ccc-1234567890ab';
    expect(consoleContext({ requestId })).toEqual({ requestId });
    expect(extraFor({ requestId })).toEqual({});
    logger.error('Failed to fetch kids', undefined, { tags: { requestId } });
    expect(
      (sentry.captureMessage.mock.calls.at(-1)?.[1] as Hint | undefined)?.tags
    ).toEqual({});
  });

  it.each([
    'Kq7Lm',
    true,
    BigInt(1),
    Symbol('x'),
    null,
    undefined,
    new String('9f1c2d3e-aaaa-4bbb-8ccc-1234567890ab'),
  ])(
    'replaces the requestId %s with [REDACTED] on the console',
    (requestId) => {
      expect(consoleContext({ requestId })).toEqual({
        requestId: '[REDACTED]',
      });
    }
  );

  const PRIMITIVES: [string, unknown][] = [
    ['an unregistered string', 'RECOVERY_CODE'],
    ['a one-time number', 482913],
    ['a small number', 7],
    ['a fraction', 401.5],
    ['a boolean', true],
    ['a bigint', BigInt(403)],
    ['a symbol', Symbol('ERR_NETWORK')],
    ['null', null],
    ['undefined', undefined],
    ['a boxed string', new String('ERR_NETWORK')],
    ['a boxed number', new Number(403)],
    ['a boxed boolean', new Boolean(true)],
    ['a boxed bigint', Object(BigInt(403))],
  ];

  const VALID: Record<string, unknown> = {
    route: '/kids/7',
    method: 'GET',
    status: 500,
    durationMs: 12,
    attempt: 2,
  };
  it.each(
    Object.entries(VALID).flatMap(([key, valid]) =>
      [true, BigInt(403), Symbol('x'), null, undefined, Object(valid)].map(
        (value) => [key, value] as const
      )
    )
  )('replaces %s given %s with [REDACTED]', (key, value) => {
    expect(extraFor({ [key]: value })).toEqual({ [key]: '[REDACTED]' });
  });

  it.each(PRIMITIVES)(
    'marks %s as an unregistered context code',
    (_n, code) => {
      expect(extraFor({ errorCode: code })).toEqual({
        errorCode: '[unregistered]',
      });
    }
  );

  it.each(PRIMITIVES)('drops %s as a thrown code', (_n, code) => {
    logger.error(
      'Failed to fetch kids',
      Object.defineProperty(new Error('x'), 'code', { value: code })
    );
    expect(exception()).not.toHaveProperty('code');
    sentry.captureMessage.mockClear();
    logger.error('Failed to fetch kids', { code });
    expect(
      (sentry.captureMessage.mock.calls[0][1] as Hint).extra.details
    ).toEqual({});
  });

  it.each(['STORY_LIMIT_EXCEEDED', 'ERR_NETWORK', 403])(
    'keeps the registered code %s in context and on a thrown value',
    (code) => {
      expect(extraFor({ errorCode: code })).toEqual({ errorCode: code });
      logger.error(
        'Failed to fetch kids',
        Object.assign(new Error('x'), { code })
      );
      expect(exception().code).toBe(code);
    }
  );

  it('keeps a registered application code and a numeric code', () => {
    expect(extraFor({ errorCode: 'STORY_LIMIT_EXCEEDED' })).toEqual({
      errorCode: 'STORY_LIMIT_EXCEEDED',
    });
    expect(extraFor({ errorCode: 403 })).toEqual({ errorCode: 403 });
  });

  it.each(['RECOVERY_CODE', 'QUOTA_EXCEEDED', 'Kq7Lm-secret', 'TOKEN_Kq7Lm'])(
    'marks an unregistered string code: %s',
    (code) => {
      expect(extraFor({ errorCode: code })).toEqual({
        errorCode: '[unregistered]',
      });
      sentry.captureMessage.mockClear();
      logger.error('Failed to fetch kids', undefined, {
        tags: { errorCode: code },
      });
      expect((sentry.captureMessage.mock.calls[0][1] as Hint).tags).toEqual({
        errorCode: '[unregistered]',
      });
    }
  );

  it.each([
    ['route', 42],
    ['method', 'STEAL'],
    ['status', 999],
    ['status', '500'],
    ['attempt', 123456],
    ['durationMs', -1],
    ['durationMs', Number.NaN],
    ['attempt', 1.5],
    ['attempt', { nested: 'Kq7Lm' }],
  ])('replaces an invalid %s value with [REDACTED]: %j', (key, value) => {
    expect(extraFor({ [key]: value })).toEqual({ [key]: '[REDACTED]' });
  });

  it('drops every other key, its name and its value', () => {
    expect(
      extraFor({
        kidId: 'k1',
        password: 'Kq7Lm',
        'kq7lm@example.com': 1,
        nested: { status: 500 },
        __proto__: { status: 500 },
      })
    ).toEqual({});
    expect(fieldsMatching(sinks(), /Kq7Lm|kq7lm|kidId|k1/)).toEqual([]);
  });

  it('ignores a context that is not a plain record', () => {
    expect(extraFor('status=500 Kq7Lm')).toEqual({});
    expect(extraFor([{ status: 500 }])).toEqual({});
    expect(extraFor(null)).toEqual({});
  });

  it('a throwing getter or a revoked proxy never throws', () => {
    const context = {};
    Object.defineProperty(context, 'status', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    expect(extraFor(context)).toEqual({ status: '[REDACTED]' });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(extraFor(proxy)).toEqual({});
    sentry.addBreadcrumb.mockClear();
    logger.warn('Failed to fetch kids', proxy as never);
    expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith({
      category: 'log',
      level: 'warning',
      message: 'Failed to fetch kids',
    });
  });

  it('tags follow the same allow-list, as strings within the tag budget', () => {
    logger.error('Failed to fetch kids', new Error('e'), {
      tags: {
        route: `/stories/${'a'.repeat(5_000)}`,
        status: 500,
        feature: 'kids',
        token: 'Kq7Lm',
      } as never,
    });
    expect(exceptionHint().tags).toEqual({
      route: '/stories/:id',
      status: '500',
    });
  });
});

describe('boxed primitives are not strings', () => {
  it('drops boxed strings, numbers and booleans from every caller slot', () => {
    const boxed = new String('/kids?token=Kq7Lm');
    logger.error(
      new String('Failed to fetch kids') as never,
      new String('Kq7Lm'),
      {
        context: {
          route: boxed,
          status: new Number(500),
          errorCode: new String('ERR_NETWORK'),
          attempt: new Boolean(true),
        } as never,
        tags: { route: boxed } as never,
      }
    );
    logger.warn('Failed to fetch kids', { route: boxed } as never);
    const [message, hint] = sentry.captureMessage.mock.calls[0] as [
      string,
      Hint,
    ];
    expect(message).toBe('[unlisted message]');
    expect(hint.extra).toEqual({
      route: '[REDACTED]',
      status: '[REDACTED]',
      errorCode: '[unregistered]',
      attempt: '[REDACTED]',
      logMessage: '[unlisted message]',
      details: {},
    });
    expect(hint.tags).toEqual({ route: '[REDACTED]' });
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });

  it('ignores boxed name, message, stack and code on a thrown error', () => {
    const err = new Error('x');
    for (const [key, value] of [
      ['name', new String('FirebaseError')],
      ['message', new String('Kq7Lm')],
      ['stack', new String('Error: Kq7Lm\n    at a (/app/x.ts:1:1)')],
      ['code', new String('ERR_NETWORK')],
    ] as const) {
      Object.defineProperty(err, key, { value });
    }
    logger.error('Failed to fetch kids', err);
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(exception().name).toBe('Error');
    expect(exception().message).toBe('[unreadable]');
    expect(exception()).not.toHaveProperty('stack');
    expect(exception()).not.toHaveProperty('code');
    expect(isExpectedFailure(err)).toBe(false);
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });
});

describe('route values are parsed as URLs', () => {
  const routeOf = (route: string) => {
    sentry.addBreadcrumb.mockClear();
    logger.warn('Failed to fetch kids', { route });
    const crumb = sentry.addBreadcrumb.mock.calls[0][0] as {
      data: { details: [{ route: string }] };
    };
    return crumb.data.details[0].route;
  };

  it.each([
    ['https://user:Kq7Lm@api.example.com/kids?token=Kq7Lm', '/kids'],
    ['/stories?%70assword=Kq7Lm&page=2', '/stories'],
    ['/stories?page=`Kq7Lm`&x=1', '/stories'],
    ['/stories#t=Kq7Lm', '/stories'],
    ['stories/categories', '/stories/categories'],
    ['/%61uth/kids', '/auth/kids'],
    ['/auth/%6Bids/Kq7Lm', '/auth/kids/:id'],
    ['/users/kq7lm%40example.com', '/users/:id'],
    ['//evil.example/Kq7Lm', '/:id'],
    ['/stories/%E0%A4%A', '/stories/:id'],
    ['Bearer Kq7Lm', '/:id'],
  ])('%s -> %s', (route, expected) => {
    expect(routeOf(route)).toBe(expected);
    expect(fieldsMatching(sinks(), /Kq7Lm|kq7lm/)).toEqual([]);
  });
});

describe('thrown values: only allow-listed structure', () => {
  it('replaces an error message with the caller message unless it is a known library message', () => {
    logger.error('Failed to fetch kids', new Error('row Kq7Lm was rejected'));
    logger.error(
      'Failed to fetch kids',
      new Error('Request failed with status code 500')
    );
    logger.error('Failed to fetch kids', new TypeError('Failed to fetch'));
    expect(exception(0).message).toBe('Failed to fetch kids');
    expect(exception(1).message).toBe('Request failed with status code 500');
    expect(exception(2).message).toBe('Failed to fetch');
    expect(spies.error.mock.calls[0]).toContainEqual(
      expect.objectContaining({ message: '[omitted]' })
    );
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });

  it('keeps known error names and codes only', () => {
    logger.error(
      'Failed to fetch kids',
      Object.assign(new Error('e'), { name: 'Kq7LmError', code: 'KQ7LM_REF' })
    );
    logger.error(
      'Failed to fetch kids',
      Object.assign(new TypeError('e'), { code: 'ERR_NETWORK' })
    );
    logger.error(
      'Failed to fetch kids',
      Object.assign(new Error('e'), { code: 'customer/ada-lovelace' })
    );
    expect(exception(0).name).toBe('Error');
    expect(exception(0)).not.toHaveProperty('code');
    expect(exception(1).name).toBe('TypeError');
    expect(exception(1).code).toBe('ERR_NETWORK');
    expect(exception(2)).not.toHaveProperty('code');
    expect(fieldsMatching(sinks(), /Kq7Lm|KQ7LM|ada-lovelace/)).toEqual([]);
  });

  it('keeps structural numbers and drops every other property', () => {
    logger.error(
      'Failed to fetch kids',
      Object.assign(new Error('x'), {
        name: 'FirebaseError',
        code: 'messaging/permission-blocked',
        detail: 'Kq7Lm',
        status: 503,
        AdaLovelace: 2,
      })
    );
    expect(exception().name).toBe('FirebaseError');
    expect(exception().code).toBe('messaging/permission-blocked');
    expect(exception().status).toBe(503);
    expect(exception()).not.toHaveProperty('detail');
    expect(exception()).not.toHaveProperty('AdaLovelace');
  });

  it('keeps cause and AggregateError members as error structure', () => {
    const inner = new Error('inner Bearer abc.def.ghi');
    logger.error('Failed to fetch kids', new Error('outer', { cause: inner }));
    logger.error(
      'Failed to fetch kids',
      new AggregateError([new Error('one me@x.io')], 'many')
    );
    expect((exception(0).cause as Error).message).toBe('[omitted]');
    const members = (exception(1) as unknown as AggregateError).errors;
    expect(members).toHaveLength(1);
    expect((members[0] as Error).message).toBe('[omitted]');
    expect(fieldsMatching(sinks(), /abc\.def|me@x/)).toEqual([]);
  });

  it('reduces a plain cause object to its structural fields', () => {
    logger.error(
      'Failed to fetch kids',
      new Error('e', {
        cause: {
          'kq7lm@example.com': 1,
          url: 'https://user:Kq7Lm@api.example.com/stories/Kq7Lm',
          status: 404,
          message: 'No kid named Kq7Lm',
        },
      })
    );
    expect(exception().cause).toEqual({ status: 404, message: '[omitted]' });
  });

  it('drops server text from service errors and string throws', () => {
    logger.error('Failed to fetch kids', {
      isAxiosError: true,
      name: 'AxiosError',
      code: 'ERR_BAD_REQUEST',
      message: 'No kid named Kq7Lm',
      status: 400,
      data: { message: 'No kid named Kq7Lm' },
      config: { method: 'get', url: 'auth/kids' },
      response: { status: 400 },
    });
    logger.error('Failed to fetch kids', 'Kq7Lm');
    logger.error('Failed to fetch kids', { message: 'Kq7Lm', status: null });
    logger.error('Failed to fetch kids', 123456);
    const [, hint] = sentry.captureMessage.mock.calls[0] as [string, Hint];
    expect(hint.contexts.http_error).toMatchObject({
      status: 400,
      method: 'GET',
      path: '/auth/kids',
      errorCode: 'ERR_BAD_REQUEST',
    });
    expect(fieldsMatching(sinks(), /Kq7Lm|123456/)).toEqual([]);
  });

  it('drops an object-valued axios code', () => {
    logger.error(
      'Failed to fetch kids',
      {
        config: { url: '/kids', method: 'get' },
        response: { status: 500 },
        code: { secret: 'CODESECRET' },
        message: 'm',
      },
      { expected: true }
    );
    expect(fieldsMatching(sinks(), 'CODESECRET')).toEqual([]);
  });

  it('redacts error names on the expected path too', () => {
    const err = new Error('boom');
    err.name = 'Failed for kid@example.com';
    logger.error('Failed to fetch kids', err, { expected: true });
    expect(spies.warn).toHaveBeenCalledOnce();
    expect(fieldsMatching(sinks(), 'kid@example.com')).toEqual([]);
  });

  it('reads err.message once per call', () => {
    let reads = 0;
    const err = new Error('x');
    err.stack = 'Error: boom\n    at fn (a.js:1:1)';
    Object.defineProperty(err, 'message', {
      get() {
        reads++;
        return 'boom';
      },
    });
    logger.error('Failed to fetch kids', err);
    expect(reads).toBe(1);
  });

  it('marks cycles and bounds nesting', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    Object.defineProperty(a, 'cause', { value: b });
    logger.error('Failed to fetch kids', b);
    expect((exception().cause as Record<string, unknown>).cause).toBe(
      '[circular]'
    );
    let deep: Error = new Error('leaf');
    for (let i = 0; i < 20; i++) {
      deep = new Error('n', { cause: deep });
    }
    logger.error('Failed to fetch kids', deep);
    let level: unknown = exception(1);
    const depths: unknown[] = [];
    while (level && typeof level === 'object') {
      level = (level as { cause?: unknown }).cause;
      depths.push(level);
    }
    expect(depths).toHaveLength(5);
    expect(depths.at(-1)).toBe('[truncated]');
  });

  it('bounds the number of AggregateError members', () => {
    logger.error(
      'Failed to fetch kids',
      new AggregateError(
        Array.from({ length: 500 }, () => new Error('x')),
        'many'
      )
    );
    expect(sentry.captureException).toHaveBeenCalledOnce();
    const members = exception().errors as unknown[];
    expect(members).toHaveLength(12);
    expect(members.filter((m) => m === '[truncated]')).toHaveLength(1);
    expect(members.at(-1)).toBe('[truncated]');
    expect(
      JSON.stringify(sentry.captureException.mock.calls).length
    ).toBeLessThan(64_000);
  });
});

describe('hostile errors never stop reporting', () => {
  it('a throwing enumerable getter does not stop console, breadcrumb or Sentry', () => {
    const err = new Error('real');
    err.stack = 'Error: real\n    at fn (a.js:1:1)';
    Object.defineProperty(err, 'status', {
      enumerable: true,
      get() {
        throw new Error('getter exploded');
      },
    });
    logger.error('Failed to fetch kids', err);
    expect(spies.error).toHaveBeenCalledOnce();
    expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error' })
    );
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(exception().message).toBe('Failed to fetch kids');
  });

  it('a throwing message/stack/cause/name getter falls back to [unreadable]', () => {
    const err = new Error('x');
    for (const prop of ['message', 'stack', 'cause', 'name']) {
      Object.defineProperty(err, prop, {
        get() {
          throw new Error('nope');
        },
      });
    }
    expect(() => logger.error('Failed to fetch kids', err)).not.toThrow();
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(exception().message).toBe('[unreadable]');
    expect(exception().cause).toBe('[unreadable]');
    expect(exception()).not.toHaveProperty('stack');
  });

  it('a throwing ownKeys trap or a revoked proxy still reports', () => {
    const err = new Error('real');
    err.stack = 'Error: real\n    at fn (a.js:1:1)';
    const proxy = new Proxy(err, {
      ownKeys() {
        throw new Error('ownKeys exploded');
      },
    });
    logger.error('Failed to fetch kids', proxy);
    expect(exception().message).toBe('Failed to fetch kids');
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => logger.error('Failed to fetch kids', revoked)).not.toThrow();
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
  });

  it('a revoked proxy thrown as the error still reports the listed message', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    logger.error('Failed to fetch kids', proxy);
    expect(spies.error).toHaveBeenCalledOnce();
    expect(sentry.captureMessage).toHaveBeenCalledWith(
      'Failed to fetch kids',
      expect.objectContaining({ level: 'error' })
    );
  });

  it('an unreadable errors collection keeps the parent report', () => {
    const { proxy, revoke } = Proxy.revocable([], {});
    revoke();
    const err = Object.assign(new Error('e'), { errors: proxy });
    logger.error('Failed to fetch kids', err);
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(exception().errors).toBe('[unreadable]');
  });

  it('an error without a stack is reported without the logger stack', () => {
    const err = new Error('e', { cause: new Error('inner') });
    delete (err as { stack?: string }).stack;
    delete (err.cause as Error as { stack?: string }).stack;
    logger.error('Failed to fetch kids', err);
    expect(exception()).not.toHaveProperty('stack');
    expect(exception().cause as Error).not.toHaveProperty('stack');
  });

  it('marks an error that is its own cause as circular', () => {
    const err = new Error('e');
    Object.defineProperty(err, 'cause', { value: err });
    logger.error('Failed to fetch kids', err);
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(exception().cause).toBe('[circular]');
  });

  it.each([
    ['a symbol', Symbol('n')],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['a string', '3'],
  ])(
    'an errors collection whose length is %s keeps the parent report',
    (_n, length) => {
      const members = new Proxy([new Error('a')], {
        get: (target, key) =>
          key === 'length' ? length : Reflect.get(target, key),
      });
      logger.error(
        'Failed to fetch kids',
        Object.assign(new Error('e'), { errors: members })
      );
      expect(sentry.captureException).toHaveBeenCalledOnce();
      expect(exception().errors).toBe('[unreadable]');
    }
  );

  it('builds the errors array itself, ignoring overridden array methods', () => {
    const raw = { config: { headers: { Authorization: 'Bearer hdrsecret' } } };
    const members = [new Error('a')];
    Object.assign(members, { slice: () => ({ map: () => [raw] }) });
    logger.error(
      'Failed to fetch kids',
      Object.assign(new Error('e'), { errors: members })
    );
    expect(exception().errors).toHaveLength(1);
    expect(fieldsMatching(sinks(), 'hdrsecret')).toEqual([]);
  });

  it('a throwing console does not stop Sentry reporting or leave the flag set', () => {
    spies.error.mockImplementation(() => {
      throw new Error('console broke');
    });
    expect(() =>
      logger.error('Failed to fetch kids', new Error('e'))
    ).not.toThrow();
    expect(sentry.captureException).toHaveBeenCalledOnce();
  });

  it('does not throw when Sentry has no client', () => {
    sentry.getClient.mockReturnValue(undefined as never);
    expect(() =>
      logger.error('Failed to fetch kids', new Error('y'))
    ).not.toThrow();
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it('does not throw when Sentry itself throws', () => {
    sentry.captureException.mockImplementation(() => {
      throw new Error('sdk down');
    });
    sentry.addBreadcrumb.mockImplementation(() => {
      throw new Error('sdk down');
    });
    expect(() =>
      logger.error('Failed to fetch kids', new Error('y'))
    ).not.toThrow();
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureException.mock.results[0].type).toBe('throw');
    expect(() => logger.warn('Failed to fetch kids')).not.toThrow();
    expect(sentry.addBreadcrumb).toHaveBeenCalledTimes(2);
    expect(sentry.addBreadcrumb.mock.results[1].type).toBe('throw');
  });
});

describe('stack frames', () => {
  const stackOf = (frames: string[], message = 'e') => {
    sentry.captureException.mockClear();
    const err = new Error(message);
    err.stack = [`Error: ${message}`, ...frames].join('\n');
    logger.error('Failed to fetch kids', err);
    return exception().stack;
  };

  it('keeps function:file:line:col, without query strings or appended causes', () => {
    expect(
      stackOf(
        [
          `    at loadKids (${APP}/_next/static/chunks/page.js?token=Kq7Lm:10:5)`,
          'Caused by: SyntaxError: Unexpected token "Kq7Lm"',
          '    at JSON.parse (<anonymous>)',
        ],
        'Kq7Lm'
      )
    ).toBe(
      [
        'Error: [omitted]',
        `    at ${APP}/_next/static/chunks/page.js:10:5`,
      ].join('\n')
    );
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });

  it('normalises page paths and keeps build output and the service worker', () => {
    expect(
      stackOf([
        `    at c (${APP}/story/kq7lm:5:6)`,
        `    at d (${USERINFO_APP}/_next/static/chunks/main.js:7:8)`,
        `    at e (${APP}/stories/AdaLovelace/reader.js:9:1)`,
        `    at f (${APP}/firebase-messaging-sw.js:3:4)`,
        `load@${APP}/%61uth/kids/Kq7Lm.js:1:2`,
      ])
    ).toBe(
      [
        'Error: [omitted]',
        `    at ${APP}/story/:id:5:6`,
        `    at ${APP}/_next/static/chunks/main.js:7:8`,
        `    at ${APP}/stories/:id/:id:9:1`,
        `    at ${APP}/firebase-messaging-sw.js:3:4`,
        `@${APP}/auth/kids/:id:1:2`,
      ].join('\n')
    );
  });

  it('keeps the file name of a build location and marks any other location', () => {
    expect(
      stackOf([
        '    at a (file:///Users/kq7lm/app/.next/server/x.js:1:2)',
        '    at b (/home/kq7lm/exports/Ada-Lovelace.js:3:4)',
        '    at c (C:\\Users\\Kq7Lm\\app\\.next\\server\\z.js:5:6)',
        '    at async run (webpack-internal:///(app-pages-browser)/./lib/w.ts:3:9)',
        '    at e (node:internal/Kq7Lm:7:8)',
        '    at f (/tmp/.nextKq7Lm/v.js:9:9)',
        '    at JSON.parse (<anonymous>)',
        '    at d (/srv/kq7lm/a b.ts:1:1)',
      ])
    ).toBe(
      [
        'Error: [omitted]',
        '    at x.js:1:2',
        '    at [external]:3:4',
        '    at z.js:5:6',
        '    at async w.ts:3:9',
        '    at [external]:7:8',
        '    at [external]:9:9',
        '    at <anonymous>',
      ].join('\n')
    );
    expect(fieldsMatching(sinks(), 'Lovelace')).toEqual([]);
    expect(fieldsMatching(sinks(), /kq7lm|Kq7Lm/)).toEqual([]);
  });

  it('marks a frame on another host as external', () => {
    expect(
      stackOf([
        '    at a (https://evil.example/_next/static/Kq7Lm.js:1:2)',
        `    at b (${APP}/_next/static/chunks/a%20Kq7Lm.js:3:4)`,
      ])
    ).toBe(
      [
        'Error: [omitted]',
        '    at [external]:1:2',
        `    at ${APP}/:id/:id/:id/:id:3:4`,
      ].join('\n')
    );
  });

  it('marks an unsupported file name and keeps the frames after it', () => {
    expect(
      stackOf([
        '    at a (/app/.next/server/[id].js:1:1)',
        '    at b (/app/.next/server/y.js:2:2)',
      ])
    ).toBe(
      ['Error: [omitted]', '    at [external]:1:1', '    at y.js:2:2'].join(
        '\n'
      )
    );
  });

  it('keeps the frames after a Promise combinator index marker', () => {
    expect(
      stackOf([
        '    at a (/app/.next/server/x.ts:1:1)',
        '    at async Promise.all (index 0)',
        '    at async Promise.allSettled (index 12)',
        '    at async b (/app/.next/server/y.ts:2:2)',
        '    at async Promise.all (index Kq7Lm)',
        '    at c (/app/.next/server/z.ts:3:3)',
      ])
    ).toBe(
      [
        'Error: [omitted]',
        '    at x.ts:1:1',
        '    at async Promise.all (index 0)',
        '    at async Promise.allSettled (index 12)',
        '    at async y.ts:2:2',
      ].join('\n')
    );
  });

  it.each([
    ['no outer frame was kept', '    at a (/app/a b.ts:1:1)'],
    ['the outer stack has no frames', ''],
  ])('stops at an appended cause when %s', (_name, outer) => {
    expect(
      stackOf(
        [
          ...(outer ? [outer] : []),
          'Caused by: SyntaxError: Kq7Lm',
          '    at Kq7Lm (/app/evil.ts:1:1)',
        ].filter(Boolean)
      )
    ).toBe('Error: [omitted]');
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });

  it('a message that fakes a frame does not become one', () => {
    expect(
      stackOf(
        [`    at real (${APP}/_next/static/a.js:1:1)`],
        'x\n    at Kq7Lm (a.js:1:1)'
      )
    ).toBe(
      ['Error: [omitted]', `    at ${APP}/_next/static/a.js:1:1`].join('\n')
    );
  });

  it('keeps a headerless stack whose frame contains the message text', () => {
    const err = new Error('app.js');
    err.stack = `load@${APP}/_next/static/chunks/app.js:10:5`;
    logger.error('Failed to fetch kids', err);
    expect(exception().stack).toBe(`@${APP}/_next/static/chunks/app.js:10:5`);
  });

  it('drops the parser excerpt from an axios-wrapped SyntaxError', () => {
    let parseError: unknown;
    try {
      JSON.parse('{"name":Ada}');
    } catch (err) {
      parseError = err;
    }
    const wrapped = AxiosError.from(parseError as Error, 'ERR_BAD_RESPONSE', {
      url: 'auth/kids',
      method: 'get',
    } as never);
    expect(wrapped.stack).toContain('Caused by: SyntaxError');
    logger.error('Failed to fetch kids', wrapped);
    expect(exception().stack).not.toContain('Caused by');
    expect((exception().cause as Error).stack).toMatch(
      /^SyntaxError: \[omitted\]\n {4}at <anonymous>\n {4}at \[external\]:\d+:\d+\n/
    );
    expect(fieldsMatching(sinks(), 'Ada')).toEqual([]);
  });
});

describe('property: the V8 stack grammar', () => {
  const asset = (name: string, at: string) =>
    `${APP}/_next/static/chunks/${name}.js:${at}`;
  const FRAMES: [string, string][] = [
    [`    at load (${asset('a', '1:2')})`, `    at ${asset('a', '1:2')}`],
    [
      `    at Object.load [as get] (${asset('a', '3:4')})`,
      `    at ${asset('a', '3:4')}`,
    ],
    [
      `    at async run (${asset('b', '5:6')})`,
      `    at async ${asset('b', '5:6')}`,
    ],
    [`    at new Story (${asset('c', '7:8')})`, `    at ${asset('c', '7:8')}`],
    ['    at Foo.<anonymous> (/app/.next/server/x.ts:9:1)', '    at x.ts:9:1'],
    [`    at ${asset('d', '2:3')}`, `    at ${asset('d', '2:3')}`],
    [`    at async ${asset('e', '4:5')}`, `    at async ${asset('e', '4:5')}`],
    ['    at JSON.parse (<anonymous>)', '    at <anonymous>'],
    ['    at Array.map (native)', '    at native'],
    [
      '    at async Promise.all (index 3)',
      '    at async Promise.all (index 3)',
    ],
    [
      `    at eval (eval at load (${asset('a', '1:2')}), <anonymous>:3:4)`,
      `    at ${asset('a', '1:2')}`,
    ],
    ['    at <anonymous>', '    at <anonymous>'],
  ];
  const MESSAGES = [
    'boom',
    'two\nlines',
    'x\n    at Kq7Lm (evil.js:1:1)',
    'at Kq7Lm (evil.js:1:1)',
    'Kq7Lm\n    at async Promise.all (index 9)',
    '    at Kq7Lm [as Kq7Lm] (evil.js:1:1)\n    at async Kq7Lm (evil.js:2:2)',
    '',
  ];
  const CAUSES = [
    '',
    '\nCaused by: SyntaxError: Kq7Lm\n    at Kq7Lm (evil.js:1:1)',
  ];

  const report = (message: string, stack: string) => {
    sentry.captureException.mockClear();
    const err = new Error(message);
    err.stack = stack;
    logger.error('Failed to fetch kids', err);
    return exception().stack;
  };

  it('keeps every frame, in order, and nothing from the message or a cause', () => {
    const header = 'Error: [omitted]';
    for (const message of MESSAGES) {
      for (const cause of CAUSES) {
        for (let i = 0; i < FRAMES.length; i++) {
          const frames = [...FRAMES.slice(i), ...FRAMES.slice(0, i)];
          const stack = `Error${message ? `: ${message}` : ''}\n${frames
            .map(([input]) => input)
            .join('\n')}${cause}`;
          expect(report(message, stack)).toBe(
            [header, ...frames.map(([, output]) => output)].join('\n')
          );
        }
      }
    }
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });

  it('keeps the frames after a JavaScriptCore native frame', () => {
    const err = new Error('x');
    err.stack = [
      'Kq7Lm@[native code]',
      `load@${asset('a', '1:2')}`,
      '[native code]',
      `@${asset('b', '3:4')}`,
      'Caused by: Kq7Lm',
      `@${asset('c', '5:6')}`,
    ].join('\n');
    logger.error('Failed to fetch kids', err);
    expect(exception().stack).toBe(
      [
        '@[native code]',
        `@${asset('a', '1:2')}`,
        '[native code]',
        `@${asset('b', '3:4')}`,
      ].join('\n')
    );
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });

  it('keeps JavaScriptCore global, eval and module code frames', () => {
    const err = new Error('x');
    err.stack = [
      `global code@${asset('a', '1:2')}`,
      `eval code@${asset('b', '3:4')}`,
      `module code@https://evil.example/Kq7Lm.js:5:6`,
      `Kq7Lm code@${asset('c', '7:8')}`,
    ].join('\n');
    logger.error('Failed to fetch kids', err);
    expect(exception().stack).toBe(
      [
        `@${asset('a', '1:2')}`,
        `@${asset('b', '3:4')}`,
        '    at [external]:5:6',
      ].join('\n')
    );
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });

  it("leaves every sanitized frame parseable by Sentry's stack parser", () => {
    const err = new Error('x');
    err.stack = [
      `load@${asset('a', '1:2')}`,
      'load@https://evil.example/Kq7Lm.js:3:4',
      'load@/home/kq7lm/Ada-Lovelace.js:5:6',
      'load@webpack-internal:///./lib/w.ts:7:8',
      'global code@https://evil.example/x.js:9:10',
      'forEach@[native code]',
      `    at a (${asset('b', '11:12')})`,
      '    at b (/home/kq7lm/x.ts:13:14)',
      '    at async c (https://evil.example/y.js:15:16)',
    ].join('\n');
    logger.error('Failed to fetch kids', err);
    const stack = exception().stack as string;
    const lines = stack.split('\n');
    expect(lines).toHaveLength(9);
    const frames = defaultStackParser(stack);
    expect(frames).toHaveLength(9);
    expect(
      frames.filter((f) => f.filename !== '[native code]').map((f) => f.lineno)
    ).toEqual([15, 13, 11, 9, 7, 5, 3, 1]);
  });

  it('drops function names from V8 and Gecko frames', () => {
    expect(
      report(
        'boom',
        [
          'Error: boom',
          `    at Kq7Lm.secret [as Kq7Lm] (${asset('a', '1:2')})`,
          `    at async Kq7Lm (${asset('b', '3:4')})`,
          `    at new Kq7Lm (${asset('c', '5:6')})`,
        ].join('\n')
      )
    ).toBe(
      [
        'Error: [omitted]',
        `    at ${asset('a', '1:2')}`,
        `    at async ${asset('b', '3:4')}`,
        `    at ${asset('c', '5:6')}`,
      ].join('\n')
    );
    const err = new Error('x');
    err.stack = `Kq7Lm@${asset('a', '1:2')}`;
    logger.error('Failed to fetch kids', err);
    expect(exception(1).stack).toBe(`@${asset('a', '1:2')}`);
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });

  it.each([
    [
      'in a later frame',
      'Error: old\n    at a (/app/x.ts:1:1)\n    at b (/app/boom.ts:1:1)',
    ],
    [
      'as a prefix of a longer header',
      'Error: boomer\n    at a (/app/x.ts:1:1)',
    ],
    ['under another name', 'TypeError: boom\n    at a (/app/x.ts:1:1)'],
    [
      'nowhere, with a header of the same length',
      'Error: abcd\n    at a (/app/.next/x.js:1:1)',
    ],
    [
      'nowhere, under a name of the same length',
      'Frror: boom\n    at a (/app/.next/x.js:1:1)',
    ],
  ])('keeps only the header when the message appears %s', (_name, stack) => {
    expect(report('boom', stack)).toBe('Error: [omitted]');
  });

  it('keeps only the header when the header is oversized', () => {
    const message = 'x'.repeat(5_000);
    expect(
      report(message, `Error: ${message}\n    at a (/app/.next/x.js:1:1)`)
    ).toBe('Error: [omitted]');
  });

  it('does not take a frame-shaped message under an empty name as a frame', () => {
    const fake = `    at evil (${APP}/_next/static/chunks/fake.js:1:1)`;
    const err = Object.assign(new Error(fake), { name: '' });
    err.stack = `${fake}\n    at real (${APP}/_next/static/chunks/real.js:2:2)`;
    logger.error('Failed to fetch kids', err);
    expect(exception().stack).toBe(
      `Error: [omitted]\n    at ${APP}/_next/static/chunks/real.js:2:2`
    );
  });

  it('does not take a frame-shaped, oversized message under an empty name as a frame', () => {
    const fake = `    at evil (${APP}/_next/static/chunks/fake.js:1:1)`;
    const err = Object.assign(new Error(`${fake}\n${'x'.repeat(5_000)}`), {
      name: '',
    });
    err.stack = `${err.message}\n    at real (${APP}/_next/static/chunks/real.js:2:2)`;
    logger.error('Failed to fetch kids', err);
    expect(exception().stack).toBe('Error: [omitted]');
  });

  it.each([
    ['counts reads', () => 'TypeError'],
    [
      'throws',
      () => {
        throw new Error('Kq7Lm');
      },
    ],
  ])('neither calls a name accessor that %s nor reads the stack', (_n, get) => {
    let nameReads = 0;
    let stackReads = 0;
    const err = new Error('x');
    Object.defineProperty(err, 'stack', {
      get: () => {
        stackReads++;
        return `Error: x\n    at a (${APP}/_next/static/chunks/a.js:1:1)`;
      },
    });
    Object.defineProperty(err, 'name', {
      get: () => {
        nameReads++;
        return get();
      },
    });
    logger.error('Failed to fetch kids', err);
    expect([nameReads, stackReads]).toEqual([0, 0]);
    expect(exception().name).toBe('Error');
    expect(exception()).not.toHaveProperty('stack');
  });

  it('does not read the stack when the name search runs out of prototypes', () => {
    let stackReads = 0;
    let proto: object = Object.create(Error.prototype, {
      name: { get: () => 'Kq7LmError' },
    });
    for (let i = 0; i < 40; i++) {
      proto = Object.create(proto);
    }
    const err = Object.setPrototypeOf(new Error('x'), proto) as Error;
    Object.defineProperty(err, 'stack', {
      get: () => {
        stackReads++;
        return 'Error: x';
      },
    });
    logger.error('Failed to fetch kids', err);
    expect(stackReads).toBe(0);
  });

  it('neither calls an inherited name accessor nor reads the stack', () => {
    let stackReads = 0;
    const proto = Object.create(Error.prototype, {
      name: {
        get: () => {
          throw new Error('Kq7Lm');
        },
      },
    });
    const err = Object.setPrototypeOf(new Error('x'), proto) as Error;
    Object.defineProperty(err, 'stack', {
      get: () => {
        stackReads++;
        return 'Error: x';
      },
    });
    logger.error('Failed to fetch kids', err);
    expect(stackReads).toBe(0);
    expect(exception().name).toBe('Error');
  });

  it('keeps frames when the header is the error name and message', () => {
    const err = Object.assign(new Error('boom'), { name: 'FirebaseError' });
    err.stack = 'FirebaseError: boom\n    at a (/app/.next/x.ts:1:1)';
    logger.error('Failed to fetch kids', err);
    expect(exception().stack).toBe('FirebaseError: [omitted]\n    at x.ts:1:1');
  });

  it('keeps only the header when the message is not in the stack', () => {
    expect(
      report(
        'boom',
        'Error: other\n    at Kq7Lm (evil.js:1:1)\n    at a (x.ts:1:1)'
      )
    ).toBe('Error: [omitted]');
  });

  it('drops the stack when the message getter throws', () => {
    const err = new Error('x');
    err.stack = 'Error: x\n    at Kq7Lm (evil.js:1:1)\n    at a (x.ts:1:1)';
    Object.defineProperty(err, 'message', {
      get() {
        throw new Error('nope');
      },
    });
    logger.error('Failed to fetch kids', err);
    expect(exception().message).toBe('[unreadable]');
    expect(exception()).not.toHaveProperty('stack');
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });
});

describe('axios errors reach Sentry with context', () => {
  it('captures a copy with tags, contexts and fingerprint, without request data', () => {
    logger.error('Failed to prepare story', makeAxiosError(500));
    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(exception().stack).toMatch(
      /^AxiosError: Request failed with status code 500\n {4}at /
    );
    expect(exception().name).toBe('AxiosError');
    expect(exception().status).toBe(500);
    expect(exceptionHint().tags).toMatchObject({
      'http.status': '500',
      'http.method': 'GET',
      'http.path': '/stories/:id/audio',
    });
    expect(exceptionHint().contexts.http_error).toMatchObject({
      status: 500,
      method: 'GET',
      path: '/stories/:id/audio',
    });
    expect(exceptionHint().fingerprint).toEqual(
      expect.arrayContaining(['GET', '/stories/:id/audio', '500'])
    );
    expect(
      fieldsMatching(
        sinks(),
        /qsecret|hdrsecret|bodysecret|leak@example|9f1c2d3e/
      )
    ).toEqual([]);
  });

  it('the HTTP summary uses only validated fields', () => {
    logger.error('Failed to fetch kids', {
      isAxiosError: true,
      status: 700,
      code: 42,
      config: { url: '/kids', method: 'get' },
    });
    const [, hint] = sentry.captureMessage.mock.calls[0] as [string, Hint];
    expect(hint.contexts.http_error).toEqual({
      name: 'AxiosError',
      message: '',
      method: 'GET',
      path: '/kids',
    });
    expect(hint.fingerprint).not.toContain('700');
  });

  it('classifies an axios error once, even if isAxiosError changes', () => {
    let reads = 0;
    const err = {
      get isAxiosError() {
        reads++;
        return reads === 1;
      },
      config: { url: '/kids/7', method: 'get' },
      status: 401,
    };
    logger.error('Failed to fetch kids', err, { expected: true });
    expect(sentry.captureMessage).toHaveBeenCalledWith(
      'Expected failure: unauthorised GET /kids/:id',
      expect.objectContaining({ level: 'warning' })
    );
  });

  it('groups HTTP failures by method, route, status and code, never by message text', () => {
    const misleading = makeAxiosError(500, '/kids/1');
    misleading.message = 'Request failed with status code 401';
    logger.error('Failed to fetch kids', misleading);
    logger.error('Failed to fetch kids', makeAxiosError(500, '/kids/2'));
    logger.error('Failed to fetch kids', makeAxiosError(502, '/kids/3'));
    expect(exception(0).message).toBe('Request failed with status code 500');
    expect(exceptionHint(0).fingerprint).toEqual(exceptionHint(1).fingerprint);
    expect(exceptionHint(0).fingerprint).not.toEqual(
      exceptionHint(2).fingerprint
    );
    expect(exceptionHint(0).fingerprint).toEqual([
      'http',
      'GET',
      '/kids/:id',
      '500',
      'ERR_BAD_RESPONSE',
    ]);
  });

  it('different endpoints get different fingerprints', () => {
    logger.error('Failed to fetch kids', makeAxiosError(500, '/kids/1'));
    logger.error('Failed to fetch kids', makeAxiosError(500, '/stories/2'));
    expect(exceptionHint(0).fingerprint).not.toEqual(
      exceptionHint(1).fingerprint
    );
  });

  const path = (url: string) => {
    sentry.captureException.mockClear();
    logger.error('Failed to fetch kids', makeAxiosError(500, url));
    return exceptionHint().tags['http.path'];
  };

  it.each([
    ['/auth/verify/abcdef123456', '/auth/verify/:id'],
    ['/invite/INVCODE', '/invite/:id'],
    ['stories/ada-and-the-moon', '/stories/:id'],
    ['users/abc123def', '/users/:id'],
    ['reset-password/Xy7Qz9', '/reset-password/:id'],
    ['stories/categories', '/stories/categories'],
    ['stories/user/library/completed', '/stories/user/library/completed'],
    ['auth/kids/9f1c2d3e-aaaa-bbbb-cccc-1234567890ab', '/auth/kids/:id'],
    ['guest/quota', '/guest/quota'],
    ['stories/login', '/stories/:id'],
    ['/api/v1/stories/voice', '/stories/:id'],
    ['/api/v1/kids/7%2F8', '/kids/:id'],
    ['guest/stories/history/audio/batch', '/guest/stories/:id/audio/:id'],
    ['kids/auth/login', '/kids/:id/:id'],
    ['stories/user', '/stories/:id'],
    ['stories/daily-challenge', '/stories/:id'],
    ['auth/link', '/:id/:id'],
    ['kids', '/kids'],
    ['%61uth/%6Bids', '/auth/kids'],
    ['https://u:Kq7Lm@api.example.com/kids?%74oken=Kq7Lm', '/kids'],
  ])('endpoint %s -> %s', (url, expected) => {
    expect(path(url)).toBe(expected);
  });

  it('an incomplete route groups with a slug', () => {
    expect(path('stories/user')).toBe(path('stories/s1'));
  });
});

describe('expected failures', () => {
  const flipping = (first: number, then: number) => {
    let reads = 0;
    return {
      isAxiosError: true,
      name: 'AxiosError',
      message: 'Request failed',
      config: { method: 'get', url: '/auth/kids' },
      response: {
        get status() {
          reads++;
          return reads === 1 ? first : then;
        },
      },
    };
  };

  it("expected: 'auto' classifies and reports one reading of a flipping status", () => {
    logger.error('Failed to fetch kids', flipping(401, 500), {
      expected: 'auto',
    });
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
    expect(sentry.captureMessage.mock.calls[0]).toEqual([
      'Expected failure: unauthorised GET /auth/kids',
      expect.objectContaining({
        level: 'warning',
        tags: expect.objectContaining({ 'http.status': '401' }),
      }),
    ]);
    sentry.captureMessage.mockClear();
    logger.error('Failed to fetch kids', flipping(500, 401), {
      expected: 'auto',
    });
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
    expect(sentry.captureMessage.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        level: 'error',
        tags: expect.objectContaining({ 'http.status': '500' }),
      })
    );
  });

  it("expected: 'auto' keeps the warn path for stable expected failures only", () => {
    logger.error('Failed to fetch kids', makeAxiosError(500), {
      expected: 'auto',
    });
    expect(spies.error).toHaveBeenCalledOnce();
    logger.error('Failed to fetch kids', makeAxiosError(429), {
      expected: 'auto',
    });
    expect(spies.warn).toHaveBeenCalledOnce();
    logger.error('Failed to fetch kids', makeAxiosError(401), {
      expected: false,
    });
    expect(spies.error).toHaveBeenCalledTimes(2);
  });

  it('reports the status it classified for a non-axios error', () => {
    const err = Object.assign(new Error('x'), {
      status: 500,
      response: { status: 401 },
    });
    logger.error('Failed to fetch kids', err, { expected: 'auto' });
    expect(spies.error).not.toHaveBeenCalled();
    expect(spies.warn.mock.calls[0]).toContainEqual(
      expect.objectContaining({ status: 401 })
    );
  });

  it('reads and reports an error shared by a cause and a member once', () => {
    let reads = 0;
    const shared = Object.defineProperty(
      new Error('Request failed'),
      'status',
      {
        get() {
          reads++;
          return reads === 1 ? 401 : 500;
        },
      }
    );
    const outer = new AggregateError([shared, shared], 'Request failed', {
      cause: shared,
    });
    logger.error('Failed to fetch kids', outer);
    const [first, second] = exception().errors as Record<string, unknown>[];
    expect(reads).toBe(1);
    expect([
      (exception().cause as Record<string, unknown>).status,
      first.status,
      second.status,
    ]).toEqual([401, 401, 401]);
  });

  it('keeps the record budget when the same error is reached many times', () => {
    let level: Error = new Error('Network Error');
    const levels = [level];
    for (let i = 0; i < 6; i++) {
      level = new AggregateError(Array(12).fill(level), 'Network Error');
      levels.push(level);
    }
    logger.error('Failed to fetch kids', new AggregateError(levels, 'x'));
    const count = (node: unknown): number =>
      node instanceof Error
        ? 1 +
          count((node as { cause?: unknown }).cause) +
          ((node as { errors?: unknown[] }).errors ?? []).reduce<number>(
            (sum, member) => sum + count(member),
            0
          )
        : 0;
    expect(count(exception())).toBeLessThanOrEqual(12);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not a string', 42],
  ])('sends no 401 outage event when the endpoint is %s', (_name, url) => {
    const error = makeAxiosError(401);
    if (error.config) {
      error.config.url = url as never;
    }
    logger.error('Failed to fetch kids', error, { expected: true });
    expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it.each(['/reports/Kq7Lm', '/kids/7/Kq7Lm', '/api/v1'])(
    'sends no 401 outage event for the unregistered route %s',
    (url) => {
      logger.error('Failed to fetch kids', makeAxiosError(401, url), {
        expected: true,
      });
      expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
      expect(sentry.captureMessage).not.toHaveBeenCalled();
      logger.error('Failed to fetch kids', networkError(url), {
        expected: true,
      });
      expect(sentry.captureMessage).toHaveBeenCalledOnce();
    }
  );

  it('keys equivalent API URLs to one outage cooldown and fingerprint', () => {
    for (const url of [
      'auth/kids',
      '/api/v1/auth/kids',
      '/api/v1/auth/kids/',
      '/auth/kids?page=2#top',
      'https://API.example.com/api/v1/auth/kids/?a=1',
    ]) {
      logger.error('Failed to fetch kids', makeAxiosError(401, url), {
        expected: true,
      });
    }
    logger.error('Failed to fetch kids', makeAxiosError(401, '/kids/7'), {
      expected: true,
    });
    expect(sentry.captureMessage).toHaveBeenCalledTimes(2);
    const [first, second] = sentry.captureMessage.mock.calls as [
      string,
      Hint,
    ][];
    expect(first[0]).toBe('Expected failure: unauthorised GET /auth/kids');
    expect(first[1].fingerprint).toEqual([
      'expected-failure',
      '401',
      'GET',
      '/auth/kids',
    ]);
    expect(second[0]).toBe('Expected failure: unauthorised GET /kids/:id');
  });

  it('sends a 401 outage event for a registered route under the api prefix', () => {
    logger.error(
      'Failed to fetch kids',
      makeAxiosError(401, '/api/v1/kids/7'),
      {
        expected: true,
      }
    );
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
  });

  it.each([
    ['empty segments', `/auth/kids${'/'.repeat(19)}unregistered`],
    ['length', `/kids/${'a'.repeat(4_000)}/unregistered`],
  ])('sends no 401 outage event for a path clipped by %s', (_name, url) => {
    logger.error('Failed to fetch kids', makeAxiosError(401, url), {
      expected: true,
    });
    expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
    logger.error('Failed to fetch kids', makeAxiosError(401, '/auth/kids'), {
      expected: true,
    });
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
  });

  it.each(['/auth//kids', '//auth/kids', '/kids//7', '/auth/kids//'])(
    'sends no 401 outage event for %s, whose empty segments are significant',
    (url) => {
      logger.error('Failed to fetch kids', makeAxiosError(401, url), {
        expected: true,
      });
      expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
      expect(sentry.captureMessage).not.toHaveBeenCalled();
    }
  );

  it('classifies a relative 401 URL in browsers without URL.canParse', () => {
    const original = Object.getOwnPropertyDescriptor(URL, 'canParse');
    Object.defineProperty(URL, 'canParse', {
      value: undefined,
      configurable: true,
    });
    try {
      logger.error('Failed to fetch kids', makeAxiosError(401, '/auth/kids'), {
        expected: true,
      });
    } finally {
      if (original) {
        Object.defineProperty(URL, 'canParse', original);
      } else {
        Reflect.deleteProperty(URL, 'canParse');
      }
    }
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
  });

  it('treats one trailing slash as the same registered route', () => {
    logger.error('Failed to fetch kids', makeAxiosError(401, '/auth/kids/'), {
      expected: true,
    });
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
  });

  it('still sends a network outage event when the endpoint is missing', () => {
    const error = networkError();
    if (error.config) {
      error.config.url = undefined;
    }
    logger.error('Failed to fetch kids', error, { expected: true });
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
  });

  it('carries one selected HTTP status and range-checked numeric fields', () => {
    logger.error(
      'Failed to fetch kids',
      Object.assign(new Error('x'), {
        status: 500,
        statusCode: 401,
        response: { status: 503 },
        errno: -3008,
        lineNumber: 12,
        columnNumber: 3,
      })
    );
    expect(exception()).toMatchObject({
      status: 503,
      errno: -3008,
      lineNumber: 12,
      columnNumber: 3,
    });
    expect(exception()).not.toHaveProperty('statusCode');
    logger.error(
      'Failed to fetch kids',
      Object.assign(new Error('x'), { statusCode: 404 })
    );
    expect(exception(1).status).toBe(404);
    expect(exception(1)).not.toHaveProperty('statusCode');
    logger.error(
      'Failed to fetch kids',
      Object.assign(new Error('x'), {
        status: 700,
        statusCode: 99,
        errno: 1e12,
        lineNumber: -1,
        columnNumber: 1.5,
      })
    );
    for (const key of [
      'status',
      'statusCode',
      'errno',
      'lineNumber',
      'columnNumber',
    ]) {
      expect(exception(2)).not.toHaveProperty(key);
    }
    logger.error('Failed to fetch kids', { status: 700 });
    expect(
      (sentry.captureMessage.mock.calls[0][1] as Hint).extra.details
    ).toEqual({});
  });

  it.each([
    ['counts', () => 500],
    [
      'throws',
      () => {
        throw new Error('Kq7Lm');
      },
    ],
  ])(
    'does not read a fallback status getter that %s when the nested status is valid',
    (_n, get) => {
      let reads = 0;
      const err = Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        config: { method: 'get', url: '/kids/7' },
        response: { status: 401 },
      });
      for (const key of ['status', 'statusCode']) {
        Object.defineProperty(err, key, {
          get: () => {
            reads++;
            return get();
          },
        });
      }
      logger.error('Failed to fetch kids', err, { expected: 'auto' });
      expect(reads).toBe(0);
      expect(spies.warn).toHaveBeenCalledOnce();
      expect(sentry.captureMessage.mock.calls[0][0]).toBe(
        'Expected failure: unauthorised GET /kids/:id'
      );
    }
  );

  it('reads an accessor-backed message once and skips the lazy stack', () => {
    let reads = 0;
    const err = new Error();
    Object.defineProperty(err, 'message', {
      get: () => {
        reads++;
        return reads === 1 ? 'Network Error' : 'Kq7Lm';
      },
    });
    logger.error('Failed to fetch kids', err);
    expect(reads).toBe(1);
    expect(exception().message).toBe('Network Error');
    expect(exception()).not.toHaveProperty('stack');
    expect(fieldsMatching(sinks(), 'Kq7Lm')).toEqual([]);
  });

  it('reports the true member count beside the sampled members', () => {
    logger.error(
      'Failed to fetch kids',
      new AggregateError(
        Array.from({ length: 50 }, () => new Error('Network Error')),
        'Network Error'
      )
    );
    expect(exception()).toMatchObject({ members: 50 });
    expect(exceptionHint().extra.details).toMatchObject({
      members: 50,
      sampled: 11,
    });
    expect(exceptionHint().extra.details).not.toHaveProperty('errorCount');
  });

  it.each([
    ['an outage event', 'auto', 'captureMessage'],
    ['an exception report', false, 'captureException'],
  ] as const)(
    'reads every property of a thrown value at most once for %s',
    (_n, expected, sink) => {
      const reads = new Map<string, number>();
      const counted = <T extends object>(label: string, target: T): T =>
        new Proxy(target, {
          get(obj, key, receiver) {
            const name = `${label}.${String(key)}`;
            reads.set(name, (reads.get(name) ?? 0) + 1);
            return Reflect.get(obj, key, receiver);
          },
        });
      const err = counted(
        'error',
        Object.assign(new Error('Network Error'), {
          isAxiosError: true,
          name: 'AxiosError',
          code: 'ERR_NETWORK',
          status: 503,
          errno: 1,
          errors: counted('errors', [
            counted('member', new Error('Network Error')),
          ]),
          cause: counted('cause', new Error('Network Error')),
          config: counted('config', { method: 'get', url: '/kids' }),
          response: counted('response', { status: 503 }),
        })
      );
      logger.error('Failed to fetch kids', err, { expected });
      expect(sentry[sink]).toHaveBeenCalledOnce();
      expect(reads.get('error.message')).toBe(1);
      expect([...reads].filter(([, n]) => n > 1)).toEqual([]);
    }
  );

  it('expected:true logs at warn (breadcrumb) instead of error', () => {
    logger.error('Failed to fetch kids', new Error('401'), { expected: true });
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
    expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
    expect(spies.warn).toHaveBeenCalledOnce();
    expect(spies.error).not.toHaveBeenCalled();
  });

  it('sends one rate-limited warning event for ERR_NETWORK', () => {
    vi.useFakeTimers();
    logger.error('Failed to fetch kids', networkError(), { expected: true });
    logger.error('Failed to fetch kids', networkError(), { expected: true });
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
    expect(sentry.captureMessage.mock.calls[0]).toEqual([
      'Expected failure: network error GET /kids/:id',
      expect.objectContaining({ level: 'warning' }),
    ]);
    vi.advanceTimersByTime(61_000);
    logger.error('Failed to fetch kids', networkError(), { expected: true });
    expect(sentry.captureMessage).toHaveBeenCalledTimes(2);
  });

  it('consecutive outage reports differ, so Sentry Dedupe keeps them, and group together', () => {
    vi.useFakeTimers();
    for (let i = 0; i < 3; i++) {
      logger.error('Failed to fetch kids', networkError(), { expected: true });
      vi.advanceTimersByTime(61_000);
    }
    const reports = sentry.captureMessage.mock.calls.map(
      ([message, hint]) => [message, (hint as Hint).fingerprint] as const
    );
    expect(reports.map(([message]) => message)).toEqual([
      'Expected failure: network error GET /kids/:id',
      'Expected failure: network error GET /kids/:id (report 2)',
      'Expected failure: network error GET /kids/:id (report 3)',
    ]);
    expect(new Set(reports.map(([, fp]) => fp.join('|'))).size).toBe(1);
    expect(reports[0][1]).toEqual([
      'expected-failure',
      'network',
      'GET',
      '/kids/:id',
    ]);
  });

  it.each([
    'auth/login',
    '/auth/login',
    'https://api.example.com/api/v1/auth/login',
    '/api/v1/auth/refresh',
    'auth/reset-password/Xy7Qz9',
    'auth/change-password',
  ])('a 401 from the auth action %s is not an outage', (url) => {
    logger.error('Failed to fetch kids', makeAxiosError(401, url), {
      expected: true,
    });
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('does not forward timeout-shaped text that came from an HTTP response, and reports a fixed description for any timeout', () => {
    const fromServer = {
      isAxiosError: true,
      name: 'AxiosError',
      message: 'timeout of 482913ms exceeded',
      status: 500,
      config: { method: 'get', url: 'kids/7' },
    };
    const clientTimeout = new AxiosError(
      'timeout of 1000ms exceeded',
      'ECONNABORTED',
      { url: 'kids/7', method: 'get', headers: new AxiosHeaders() } as never
    );

    logger.error('Failed to fetch kids', fromServer);
    logger.error('Failed to fetch kids', clientTimeout);

    expect(fieldsMatching(sinks(), '482913')).toEqual([]);
    expect(fieldsMatching(sinks(), 'timeout of')).toEqual([]);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({
      contexts: { http_error: { message: '[omitted]' } },
    });
    expect(exception().message).toBe('Request timed out');
  });

  it('does not convert an object-valued error name to text before reading the stack', () => {
    const convert = vi.fn(() => 'Injected');
    const error = new Error('boom');
    Object.defineProperty(error, 'name', {
      value: { toString: convert },
      configurable: true,
      writable: true,
    });

    logger.error('Failed to fetch kids', error);

    expect(convert).not.toHaveBeenCalled();
  });

  it('selects the failure status before reading diagnostic numbers that a getter could change', () => {
    const rejection = {
      isAxiosError: true,
      name: 'AxiosError',
      code: 'ERR_BAD_RESPONSE',
      status: 500,
      config: { method: 'get', url: 'auth/kids' },
    };
    Object.defineProperty(rejection, 'errno', {
      get: () => {
        rejection.status = 401;
        return 1;
      },
    });

    logger.error('Failed to fetch kids', rejection, { expected: 'auto' });

    expect(sentry.captureMessage).toHaveBeenCalledOnce();
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({
      level: 'error',
    });
  });

  it('does not read the stack when the prototype chain cannot be walked to its end', () => {
    let stackReads = 0;
    const target = new Error('boom');
    Object.defineProperty(target, 'stack', {
      get: () => {
        stackReads++;
        return `Error: boom\n    at a (${APP}/_next/static/chunks/a.js:1:1)`;
      },
    });
    let lookups = 0;
    const proxy = new Proxy(target, {
      getPrototypeOf(base) {
        lookups++;
        if (lookups > 1) {
          throw new Error('trap');
        }
        return Reflect.getPrototypeOf(base);
      },
    });

    logger.error('Failed to fetch kids', proxy);

    expect(stackReads).toBe(0);
  });

  it('classifies an HTTP failure by the code it carried, even when a message accessor rewrites the code', () => {
    const error = makeAxiosError(500, 'kids/7');
    Object.defineProperty(error, 'message', {
      get: () => {
        error.code = 'ERR_NETWORK';
        return 'Request failed with status code 500';
      },
    });

    logger.error('Failed to fetch kids', error, { expected: 'auto' });

    expect(sentry.captureException).toHaveBeenCalledOnce();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('judges a 401 by the request it was raised for, even when a message accessor rewrites the request URL', () => {
    const error = makeAxiosError(401, 'auth/login');
    Object.defineProperty(error, 'message', {
      get: () => {
        if (error.config) {
          error.config.url = 'auth/kids';
        }
        return 'Request failed with status code 401';
      },
    });

    logger.error('Failed to fetch kids', error, { expected: true });

    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it.each([
    'kids/7',
    'auth/kids',
    'auth/linked-accounts',
    'stories/login',
    '/kids/auth',
  ])('a 401 from %s is reported', (url) => {
    logger.error('Failed to fetch kids', makeAxiosError(401, url), {
      expected: true,
    });
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
  });

  it('not for 429, aborts, or when the browser is offline', () => {
    logger.error('Failed to fetch kids', makeAxiosError(429, '/kids/7'), {
      expected: true,
    });
    logger.error('Failed to fetch kids', new DOMException('a', 'AbortError'), {
      expected: true,
    });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    logger.error('Failed to fetch kids', networkError(), { expected: true });
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('keeps the rate-limiter map bounded without evicting a key inside its cooldown', () => {
    vi.useFakeTimers();
    const methods = [
      'get',
      'post',
      'put',
      'patch',
      'delete',
      'head',
      'options',
    ];
    const urls = Array.from({ length: 19 }, (_, n) => `kids${'/x'.repeat(n)}`);
    const send = (method: string, url: string, first: boolean) => {
      const error = networkError(first ? url : `stories/${url}`);
      if (error.config) {
        error.config.method = method;
      }
      logger.error('Failed to fetch kids', error, { expected: true });
    };
    for (const first of [true, false]) {
      for (const method of methods) {
        for (const url of urls) {
          send(method, url, first);
        }
      }
    }
    expect(sentry.captureMessage).toHaveBeenCalledTimes(200);
    sentry.captureMessage.mockClear();
    send('get', urls[0], true);
    send('options', urls[18], false);
    expect(sentry.captureMessage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(61_000);
    send('options', urls[18], false);
    send('get', urls[0], true);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(2);
    sentry.captureMessage.mockClear();
    send('options', urls[18], false);
    send('get', urls[0], true);
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('keeps an expired entry until the capture that needed its slot succeeds', () => {
    vi.useFakeTimers();
    const methods = [
      'get',
      'post',
      'put',
      'patch',
      'delete',
      'head',
      'options',
    ];
    const urls = Array.from({ length: 19 }, (_, n) => `kids${'/x'.repeat(n)}`);
    const combos = methods.flatMap((method) =>
      urls.flatMap((url) =>
        [true, false].map((first) => ({ method, url, first }))
      )
    );
    const send = ({
      method,
      url,
      first,
    }: {
      method: string;
      url: string;
      first: boolean;
    }) => {
      const error = networkError(first ? url : `stories/${url}`);
      if (error.config) {
        error.config.method = method;
      }
      logger.error('Failed to fetch kids', error, { expected: true });
    };
    const [expiring, ...others] = combos;
    send(expiring);
    vi.advanceTimersByTime(61_000);
    for (const combo of others.slice(0, 199)) {
      send(combo);
    }
    expect(sentry.captureMessage).toHaveBeenCalledTimes(200);
    sentry.captureMessage.mockClear();
    sentry.captureMessage.mockImplementationOnce(() => {
      throw new Error('sdk down');
    });

    send(others[199]);
    send(expiring);

    expect(sentry.captureMessage).toHaveBeenLastCalledWith(
      'Expected failure: network error GET /kids (report 2)',
      expect.anything()
    );
  });

  it('retries after a capture that threw', () => {
    vi.useFakeTimers();
    sentry.captureMessage.mockImplementationOnce(() => {
      throw new Error('sdk down');
    });
    logger.error('Failed to fetch kids', networkError(), { expected: true });
    vi.advanceTimersByTime(1_000);
    logger.error('Failed to fetch kids', networkError(), { expected: true });
    expect(sentry.captureMessage).toHaveBeenCalledTimes(2);
  });

  it('a backward wall-clock step neither suppresses nor reopens the window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:10:00Z'));
    logger.error('Failed to fetch kids', networkError(), { expected: true });
    vi.setSystemTime(new Date('2026-01-01T00:09:59.999Z'));
    logger.error('Failed to fetch kids', networkError(), { expected: true });
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
    vi.setSystemTime(new Date('2026-01-01T00:05:00Z'));
    vi.advanceTimersByTime(61_000);
    logger.error('Failed to fetch kids', networkError(), { expected: true });
    expect(sentry.captureMessage).toHaveBeenCalledTimes(2);
  });
});

describe('isExpectedFailure', () => {
  const axiosConfig = { headers: new AxiosHeaders() } as never;
  const kinds: [string, () => unknown, boolean, boolean][] = [
    ['AbortError', () => new DOMException('a', 'AbortError'), true, true],
    ['CanceledError', () => ({ name: 'CanceledError' }), true, true],
    ['ERR_CANCELED', () => new AxiosError('c', 'ERR_CANCELED'), true, true],
    ['ERR_NETWORK', () => new AxiosError('n', 'ERR_NETWORK'), true, true],
    [
      'ECONNABORTED',
      () => new AxiosError('t', 'ECONNABORTED', axiosConfig),
      false,
      true,
    ],
    [
      'ETIMEDOUT',
      () => new AxiosError('t', 'ETIMEDOUT', axiosConfig),
      false,
      true,
    ],
    ['fetch TypeError', () => new TypeError('Failed to fetch'), false, true],
    ['Safari fetch TypeError', () => new TypeError('Load failed'), false, true],
    [
      'Firefox fetch TypeError',
      () => new TypeError('NetworkError when attempting to fetch resource.'),
      false,
      true,
    ],
    [
      'other TypeError',
      () => new TypeError('Failed to fetch the avatar config from cache'),
      false,
      false,
    ],
    ['401', () => makeAxiosError(401), true, true],
    ['429', () => makeAxiosError(429), true, true],
    ['403', () => makeAxiosError(403), false, false],
    ['500', () => makeAxiosError(500), false, false],
    ['plain 401 status', () => ({ status: 401 }), true, true],
    [
      'ERR_BAD_OPTION_VALUE',
      () => new AxiosError('bad option', 'ERR_BAD_OPTION_VALUE', axiosConfig),
      false,
      false,
    ],
    ['ERR_BAD_REQUEST', () => makeAxiosError(400), false, false],
    ['SyntaxError', () => new SyntaxError('bad json'), false, false],
    ['plain Error', () => new Error('render failed'), false, false],
    ['string', () => 'Failed to fetch', false, false],
    ['null', () => null, false, false],
  ];

  it.each(kinds)(
    '%s: online %s, offline %s',
    (_name, make, online, offline) => {
      expect(isExpectedFailure(make())).toBe(online);
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      expect(isExpectedFailure(make())).toBe(offline);
    }
  );

  it.each([
    ['an object message', { toString: () => 'Failed to fetch' }],
    ['a String object', Object('Failed to fetch')],
  ])('an offline TypeError with %s is not expected', (_name, message) => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const err = new TypeError('x');
    Object.defineProperty(err, 'message', { value: message });
    expect(isExpectedFailure(err)).toBe(false);
  });

  it('a caller status is expected online and offline', () => {
    expect(isExpectedFailure(makeAxiosError(403), { statuses: [403] })).toBe(
      true
    );
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(isExpectedFailure(makeAxiosError(403), { statuses: [403] })).toBe(
      true
    );
  });

  it.each([
    [{ response: { status: 0 }, status: 401 }, true],
    [{ response: { status: 500 }, status: 401 }, false],
    [{ response: { status: 401 }, status: 500 }, true],
    [{ response: { status: '401' }, status: 429 }, true],
  ])('status is chosen like the HTTP summary: %j', (error, expected) => {
    expect(isExpectedFailure(error)).toBe(expected);
  });

  const throwing = () => {
    throw new Error('getter');
  };

  it.each([
    [
      'top-level status',
      {
        response: { status: 401 },
        get status() {
          return throwing();
        },
      },
    ],
    [
      'name and code',
      {
        response: { status: 401 },
        get name() {
          return throwing();
        },
        get code() {
          return throwing();
        },
      },
    ],
    [
      'response status, with a valid top-level status',
      {
        get response() {
          return throwing();
        },
        status: 401,
      },
    ],
  ])('an unreadable %s does not hide a valid status', (_name, error) => {
    expect(isExpectedFailure(error)).toBe(true);
  });

  it('the HTTP summary picks the same status when a fallback is unreadable', () => {
    logger.error(
      'Failed to fetch kids',
      {
        isAxiosError: true,
        config: { url: '/kids/7', method: 'get' },
        response: { status: 401 },
        get status() {
          return throwing();
        },
      },
      { expected: true }
    );
    expect(sentry.captureMessage).toHaveBeenCalledWith(
      'Expected failure: unauthorised GET /kids/:id',
      expect.objectContaining({ level: 'warning' })
    );
  });

  it('returns false when reading the error throws', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        },
      }
    );
    expect(isExpectedFailure(hostile)).toBe(false);
  });
});

describe('console breadcrumb de-duplication', () => {
  it("recognises only the logger's own console call while it is in flight", () => {
    const seen: boolean[] = [];
    spies.warn.mockImplementation((...args: unknown[]) => {
      seen.push(isLoggerConsoleCall(args, 'warn'));
      seen.push(isLoggerConsoleCall(['raw warning'], 'warn'));
    });
    logger.warn('Failed to fetch kids', { status: 404 });
    expect(seen).toEqual([true, false]);
    expect(isLoggerConsoleCall(spies.warn.mock.calls[0], 'warn')).toBe(false);
  });

  it('keeps each outer call recognised inside its write after a nested write', () => {
    const seen: [string, boolean][] = [];
    spies.error.mockImplementationOnce((...outer: unknown[]) => {
      logger.warn('Failed to fetch kids');
      seen.push(['error', isLoggerConsoleCall(outer, 'error')]);
    });
    spies.warn.mockImplementationOnce((...middle: unknown[]) => {
      logger.info('Failed to fetch kids');
      seen.push(['warn', isLoggerConsoleCall(middle, 'warn')]);
    });
    spies.info.mockImplementationOnce((...inner: unknown[]) => {
      seen.push(['info', isLoggerConsoleCall(inner, 'info')]);
    });
    logger.error('Failed to fetch kids', new Error('e'));
    expect(seen).toEqual([
      ['info', true],
      ['warn', true],
      ['error', true],
    ]);
    for (const level of ['error', 'warn', 'info'] as const) {
      expect(isLoggerConsoleCall(spies[level].mock.calls[0], level)).toBe(
        false
      );
    }
  });

  it('keeps the outer call recognised when a nested console write throws', () => {
    const seen: boolean[] = [];
    spies.error.mockImplementationOnce((...outer: unknown[]) => {
      logger.warn('Failed to fetch kids');
      seen.push(isLoggerConsoleCall(outer, 'error'));
    });
    spies.warn.mockImplementationOnce(() => {
      throw new Error('console down');
    });
    logger.error('Failed to fetch kids', new Error('e'));
    expect(seen).toEqual([true]);
    expect(isLoggerConsoleCall(spies.error.mock.calls[0], 'error')).toBe(false);
  });
});

describe('every sink payload is valid JSON', () => {
  it('round-trips the extra, tags, contexts and breadcrumbs unchanged', () => {
    const shared = { status: 500 };
    logger.error('Failed to prepare story', makeAxiosError(500), {
      context: { ...shared, route: '/stories/1', durationMs: 3 },
      tags: shared,
    });
    logger.error(
      'Failed to fetch kids',
      new Error('e', { cause: new AggregateError([new Error('x')]) })
    );
    logger.warn('Failed to fetch kids', { status: 404 });
    logger.warn('Failed to fetch kids');
    logger.error('Failed to fetch kids', undefined, { tags: { status: 500 } });
    const payloads = [
      ...sentry.captureMessage.mock.calls.map(([, hint]) => hint),
      ...sentry.captureException.mock.calls.map(([, hint]) => hint),
      ...sentry.addBreadcrumb.mock.calls.map(([crumb]) => crumb),
    ];
    for (const payload of payloads) {
      expect(JSON.parse(JSON.stringify(payload))).toStrictEqual(payload);
    }
    const copy = exception(1);
    const record = { ...copy, message: copy.message, stack: copy.stack };
    expect(() => JSON.stringify(record)).not.toThrow();
  });
});

describe('property: no secret in a caller value reaches any sink', () => {
  const PIECES = ['Qa7x', 'Wb8y'];
  const SECRETS = [
    'Qa7x`Wb8y',
    "Qa7x'Wb8y",
    'Qa7x"Wb8y',
    'Qa7x Wb8y',
    'Qa7x\\Wb8y',
    'Qa7x#Wb8y',
    'Qa7x&Wb8y',
    'Qa7x%26Wb8y',
    'Qa7x%60Wb8y',
    'Qa7x,Wb8y',
    'Qa7x;Wb8y',
    'Qa7x\nWb8y',
    'Qa7x＝Wb8y',
    'Qa7x/Wb8y',
    'Qa7x.Wb8y.Zz',
    'eyJQa7x.eyJWb8y.sig',
  ];
  const KEYS = [
    'password',
    'token',
    'access_token',
    'Authorization',
    'cookie',
    'email',
    'otp',
    'pin',
    'api_key',
    'sid',
  ];
  const encodeFirst = (key: string) =>
    `%${key.charCodeAt(0).toString(16)}${key.slice(1)}`;
  const FORMATS: [string, (key: string, secret: string) => string][] = [
    ['query', (k, s) => `https://api.example.com/kids?${k}=${s}&page=1`],
    [
      'encoded query',
      (k, s) => `/kids?${encodeFirst(k)}=${encodeURIComponent(s)}`,
    ],
    ['userinfo', (k, s) => `https://${k}:${encodeURIComponent(s)}@a.io/kids`],
    ['header', (k, s) => `${k}: ${s}`],
    ['bearer header', (_k, s) => `Authorization: Bearer ${s}`],
    ['JSON', (k, s) => JSON.stringify({ [k]: s, ok: 1 })],
    ['free text', (k, s) => `could not save ${k} ${s} for the kid`],
  ];

  const feed = (text: string) => {
    const context = {
      route: text,
      method: text,
      errorCode: text,
      requestId: text,
      status: text,
      note: text,
      [text]: 1,
    };
    const err = Object.assign(new Error(text), {
      name: text,
      code: text,
      detail: text,
    });
    err.stack = `Error: ${text}\n    at ${text} (https://app.example.com/${text}:1:2)\n    at f (/home/${text}/x.ts:1:2)`;
    logger.error(text as never, err, {
      context: context as never,
      tags: context as never,
    });
    logger.error('Failed to fetch kids', text);
    logger.error('Failed to fetch kids', { message: text, [text]: text });
    logger.error(
      'Failed to fetch kids',
      {
        isAxiosError: true,
        message: text,
        code: text,
        config: { url: text, method: text },
        response: { status: 500, data: text },
      },
      { expected: true }
    );
    logger.error(
      'Failed to fetch kids',
      new AxiosError(text, 'ERR_NETWORK', {
        url: text,
        method: 'get',
        headers: new AxiosHeaders(),
      } as never),
      { expected: true }
    );
    logger.warn(text as never, context as never);
    logger.info(text as never, context as never);
    const enc = encodeURIComponent(text);
    const fn = text.replace(/[^\w$.]/g, '_');
    const framed = Object.assign(new Error(text), { name: text });
    framed.stack = [
      `${text}: ${text}`,
      `    at ${fn} (https://app.example.com/${enc}/a.js:1:2)`,
      `    at ${APP}/kids/${enc}:3:4`,
      `    at async ${fn} (/app/.next/server/${enc}.js:5:6)`,
      `    at ${fn} (file:///home/${enc}/.next/x.js:6:6)`,
      `${fn}@${APP}/_next/static/chunks/${enc}.js:7:8`,
      `    at ${fn} (${APP}/_next/static/chunks/safe.js:9:9)`,
    ].join('\n');
    logger.error('Failed to fetch kids', framed);
    expect(
      (sentry.captureException.mock.calls.at(-1)?.[0] as Error | undefined)
        ?.stack
    ).toBe(
      [
        'Error: [omitted]',
        '    at [external]:1:2',
        `    at ${APP}/kids/:id:3:4`,
        '    at async [external]:5:6',
        '    at x.js:6:6',
        `@${APP}/:id/:id/:id/:id:7:8`,
        `    at ${APP}/_next/static/chunks/safe.js:9:9`,
      ].join('\n')
    );
  };

  for (const [format, build] of FORMATS) {
    it.each(KEYS)(`${format}: %s`, (key) => {
      for (const secret of SECRETS) {
        feed(build(key, secret));
      }
      for (const piece of PIECES) {
        expect(fieldsMatching(sinks(), piece)).toEqual([]);
      }
    });
  }
});

describe('what Sentry receives after beforeSend', () => {
  const requestId = '9f1c2d3e-aaaa-4bbb-8ccc-1234567890ab';
  const context: LogContext = {
    route: '/kids/7?token=Kq7Lm',
    method: 'get',
    status: 400,
    errorCode: 'ERR_BAD_REQUEST',
    durationMs: 12,
    requestId,
    attempt: 1,
  };
  const sent = (hint: Hint, message?: string) =>
    beforeSend(
      {
        type: undefined,
        message,
        level: 'error',
        tags: hint.tags,
        extra: hint.extra,
        contexts: hint.contexts,
        fingerprint: hint.fingerprint,
      } as never,
      {}
    ) as unknown as Hint;

  it('keeps exactly the allowed context, tags and HTTP summary', () => {
    logger.error('Failed to fetch kids', makeAxiosError(400, '/kids/7'), {
      context,
      tags: { errorCode: 'STORY_LIMIT_EXCEEDED', requestId },
    });
    const event = sent(exceptionHint());
    expect(event.extra).toEqual({
      route: '/kids/:id',
      method: 'GET',
      status: 400,
      errorCode: 'ERR_BAD_REQUEST',
      durationMs: 12,
      attempt: 1,
      logMessage: 'Failed to fetch kids',
      details: {
        name: 'AxiosError',
        message: 'Request failed with status code 400',
        errorCode: 'ERR_BAD_RESPONSE',
        status: 400,
        method: 'GET',
        path: '/kids/:id',
      },
    });
    expect(event.tags).toEqual({
      errorCode: 'STORY_LIMIT_EXCEEDED',
      'http.status': '400',
      'http.method': 'GET',
      'http.path': '/kids/:id',
    });
    expect(event.contexts).toEqual({
      http_error: {
        name: 'AxiosError',
        message: 'Request failed with status code 400',
        errorCode: 'ERR_BAD_RESPONSE',
        status: 400,
        method: 'GET',
        path: '/kids/:id',
      },
    });
    expect(event.fingerprint).toEqual([
      'http',
      'GET',
      '/kids/:id',
      '400',
      'ERR_BAD_RESPONSE',
    ]);
  });

  it('keeps the outage event fields', () => {
    logger.error('Failed to fetch kids', makeAxiosError(401, '/kids/7'), {
      expected: true,
      context,
    });
    const [message, hint] = sentry.captureMessage.mock.calls[0] as [
      string,
      Hint,
    ];
    const event = sent(hint, message);
    expect(event.tags).toEqual({
      'http.method': 'GET',
      'http.path': '/kids/:id',
      'http.status': '401',
      expected: 'true',
    });
    expect(event.extra).toEqual({ logMessage: 'Failed to fetch kids' });
    expect(event.fingerprint).toEqual([
      'expected-failure',
      '401',
      'GET',
      '/kids/:id',
    ]);
  });

  it('sends each context field only to extra and breadcrumbs, and requestId nowhere', () => {
    const fields: LogContext = {
      route: '/stories/7/audio',
      method: 'patch',
      status: 418,
      errorCode: 'STORY_LIMIT_EXCEEDED',
      durationMs: 12.5,
      requestId,
      attempt: 3,
    };
    logger.warn('Failed to fetch kids', fields);
    logger.error('Failed to fetch kids', new Error('x'), { context: fields });
    logger.error('Failed to fetch kids', makeAxiosError(401, '/kids/7'), {
      expected: true,
      context: fields,
    });
    const breadcrumbs = sentry.addBreadcrumb.mock.calls.map(([crumb]) => crumb);
    const events = [
      [undefined, exceptionHint()],
      sentry.captureMessage.mock.calls[0],
    ].map(([message, hint]) => {
      const { tags, extra, contexts, fingerprint } = hint as Hint;
      return beforeSend(
        {
          type: undefined,
          message,
          tags,
          extra,
          contexts,
          fingerprint,
          breadcrumbs,
        } as never,
        {}
      ) as unknown as Record<string, unknown>;
    });
    const keysIn = (node: unknown, found = new Set<string>()): Set<string> => {
      if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          found.add(key);
          keysIn(value, found);
        }
      }
      return found;
    };
    const surfaces = [
      'extra',
      'tags',
      'contexts',
      'breadcrumbs',
      'fingerprint',
      'message',
    ];
    const reach = (field: string) =>
      surfaces.filter((surface) =>
        events.some((event) => keysIn({ x: event[surface] }).has(field))
      );
    for (const field of Object.keys(fields)) {
      expect([field, reach(field)]).toEqual([
        field,
        field === 'requestId' ? [] : ['extra', 'breadcrumbs'],
      ]);
    }
    expect(events[0].extra).toMatchObject({
      route: '/stories/:id/audio',
      method: 'PATCH',
      status: 418,
      errorCode: 'STORY_LIMIT_EXCEEDED',
      durationMs: 12.5,
      attempt: 3,
    });
    expect(fieldsMatching(events, requestId)).toEqual([]);
    expect(fieldsMatching(breadcrumbs, requestId)).toEqual([]);
  });

  it('keeps a deep cause status within three levels of breadcrumb data', () => {
    let cause: unknown = {
      status: 503,
      name: 'AxiosError',
      code: 'ERR_BAD_RESPONSE',
    };
    for (let i = 0; i < 4; i++) {
      cause = new Error('Network Error', { cause });
    }
    logger.error('Failed to fetch kids', cause, { expected: true });
    logger.error('Failed to fetch kids', {
      message: 'x',
      cause: (cause as Error).cause,
    });
    const breadcrumbs = sentry.addBreadcrumb.mock.calls.map(([crumb]) => crumb);
    const [message, hint] = sentry.captureMessage.mock.calls[0] as [
      string,
      Hint,
    ];
    const event = beforeSend(
      { type: undefined, message, extra: hint.extra, breadcrumbs } as never,
      {}
    ) as unknown as {
      extra: Record<string, unknown>;
      breadcrumbs: { data?: Record<string, unknown> }[];
    };
    const depth = (node: unknown): number =>
      node && typeof node === 'object'
        ? 1 + Math.max(0, ...Object.values(node).map(depth))
        : 0;
    for (const crumb of event.breadcrumbs) {
      expect(depth(crumb.data)).toBeLessThanOrEqual(3);
    }
    expect(depth(event.extra)).toBeLessThanOrEqual(3);
    expect(event.breadcrumbs[0].data).toEqual({
      details: [
        {
          name: 'Error',
          message: 'Network Error',
          causeName: 'AxiosError',
          causeStatus: 503,
          causeErrorCode: 'ERR_BAD_RESPONSE',
        },
      ],
    });
    expect(event.extra.details).toEqual({
      message: '[omitted]',
      causeName: 'AxiosError',
      causeStatus: 503,
      causeErrorCode: 'ERR_BAD_RESPONSE',
    });
  });

  it('puts the approved error summary on exception events', () => {
    const err = Object.assign(new Error('Kq7Lm'), {
      name: 'FirebaseError',
      code: 'messaging/token-subscribe-failed',
      cause: { status: 503 },
    });
    logger.error('Failed to fetch kids', err, {
      context: { requestId, status: 500 },
    });
    expect(sentry.captureException).toHaveBeenCalledOnce();
    const event = sent(exceptionHint());
    expect(event.extra).toEqual({
      status: 500,
      logMessage: 'Failed to fetch kids',
      details: {
        name: 'FirebaseError',
        message: '[omitted]',
        errorCode: 'messaging/token-subscribe-failed',
        causeStatus: 503,
      },
    });
    expect(fieldsMatching(event, /Kq7Lm|9f1c2d3e/)).toEqual([]);
  });
});
