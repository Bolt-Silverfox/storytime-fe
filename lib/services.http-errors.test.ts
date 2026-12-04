import * as Sentry from '@sentry/nextjs';
import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fieldsMatching } from '@/test/fields-matching';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/lib/axios', () => ({ default: { get } }));
vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
  getClient: vi.fn(() => ({})),
}));

import { configureLogger, isExpectedFailure, logger } from './logger';
import {
  getAvailableVoicesService,
  getDailyChallengesService,
  getKidsService,
  getStoryByIdService,
} from './services';

const sentry = vi.mocked(Sentry);

const httpError = (url: string, status?: number, request: unknown = {}) => {
  const config = { url, method: 'get', headers: new AxiosHeaders() };
  const err = new AxiosError(
    status ? `Request failed with status code ${status}` : 'Network Error',
    status ? 'ERR_BAD_REQUEST' : 'ERR_NETWORK',
    config as never,
    request
  );
  if (status) {
    err.response = {
      status,
      statusText: 'x',
      headers: {},
      config: config as never,
      data: { message: 'Unauthorized', email: 'kid@example.com' },
    };
  }
  return err;
};

const services: [string, () => Promise<unknown>, string, string][] = [
  ['getKidsService', () => getKidsService(), 'auth/kids', '/auth/kids'],
  [
    'getAvailableVoicesService',
    () => getAvailableVoicesService(),
    'voice/available',
    '/voice/available',
  ],
  [
    'getStoryByIdService',
    () => getStoryByIdService('s1'),
    'stories/s1',
    '/stories/:id',
  ],
  [
    'getDailyChallengesService',
    () => getDailyChallengesService('k1'),
    'stories/daily-challenge/kid/k1',
    '/stories/daily-challenge/kid/:id',
  ],
];

const caught = async (call: () => Promise<unknown>) => {
  try {
    await call();
  } catch (err) {
    return err;
  }
  throw new Error('expected a rejection');
};

beforeEach(() => {
  vi.clearAllMocks();
  sentry.getClient.mockReturnValue({} as never);
  configureLogger({ environment: 'test' });
});

describe.each(services)('%s errors', (_name, call, url, path) => {
  it('keep the caller-facing message, status and body', async () => {
    get.mockRejectedValueOnce(httpError(url, 401));
    const err = (await caught(call)) as Record<string, unknown>;
    expect(err.message).toBe('Unauthorized');
    expect(err.status).toBe(401);
    expect(err.data).toEqual({
      message: 'Unauthorized',
      email: 'kid@example.com',
    });
  });

  it('let the logger report a 401 outage for the endpoint', async () => {
    get.mockRejectedValueOnce(httpError(url, 401));
    const err = await caught(call);
    logger.error('Failed to fetch kids', err, {
      expected: 'auto',
    });
    expect(sentry.captureMessage).toHaveBeenCalledOnce();
    const [message, hint] = sentry.captureMessage.mock.calls[0] as [
      string,
      { tags: Record<string, string> },
    ];
    expect(get).toHaveBeenCalledWith(url);
    expect(message).toBe(`Expected failure: unauthorised GET ${path}`);
    expect(hint.tags['http.path']).toBe(path);
    expect(hint.tags['http.status']).toBe('401');
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        message: 'Failed to fetch kids',
      })
    );
    expect(
      fieldsMatching(
        [sentry.captureMessage.mock.calls, sentry.addBreadcrumb.mock.calls],
        'kid@example.com'
      )
    ).toEqual([]);
  });

  it('keep ERR_NETWORK when there is no response', async () => {
    get.mockRejectedValueOnce(httpError(url));
    const err = (await caught(call)) as Record<string, unknown>;
    expect(err.message).toBe('No response from server');
    expect(err.status).toBeNull();
    expect(isExpectedFailure(err)).toBe(true);
    logger.error('Failed to fetch kids', err, {
      expected: 'auto',
    });
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage.mock.calls[0]?.[0]).toBe(
      `Expected failure: network error GET ${path}`
    );
  });

  it('treats a native XHR abort as expected while the browser is online, keeping the caller-facing message', async () => {
    const aborted = httpError(url, undefined, {});
    aborted.code = 'ECONNABORTED';
    aborted.message = 'Request aborted';
    get.mockRejectedValueOnce(aborted);
    const err = (await caught(call)) as Record<string, unknown>;

    expect(err.message).toBe('No response from server');
    expect(isExpectedFailure(err)).toBe(true);
    logger.error('Failed to fetch kids', err, { expected: 'auto' });
    expect(sentry.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        message: 'Failed to fetch kids',
      })
    );
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('keeps an online timeout on the error-reporting path', async () => {
    const timedOut = httpError(url, undefined, {});
    timedOut.code = 'ECONNABORTED';
    timedOut.message = 'timeout of 1000ms exceeded';
    get.mockRejectedValueOnce(timedOut);
    const err = (await caught(call)) as Record<string, unknown>;

    expect(isExpectedFailure(err)).toBe(false);
  });

  it.each([
    ['ERR_NETWORK', 'Network Error'],
    ['ECONNABORTED', 'timeout of 1000ms exceeded'],
  ])(
    'keep %s and the endpoint when there is no request either',
    async (code, message) => {
      const err = httpError(url, undefined, null);
      err.code = code;
      err.message = message;
      get.mockRejectedValueOnce(err);
      const caught_ = (await caught(call)) as Record<string, unknown>;
      expect(caught_).toMatchObject({
        message,
        code,
        status: null,
        config: { method: 'get', url },
      });
      const offline = vi
        .spyOn(navigator, 'onLine', 'get')
        .mockReturnValue(false);
      try {
        expect(isExpectedFailure(caught_)).toBe(true);
        logger.error('Failed to fetch kids', caught_, {
          expected: 'auto',
        });
        expect(sentry.addBreadcrumb).toHaveBeenCalledOnce();
        expect(sentry.addBreadcrumb).toHaveBeenCalledWith(
          expect.objectContaining({
            level: 'warning',
            message: 'Failed to fetch kids',
          })
        );
        expect(sentry.captureException).not.toHaveBeenCalled();
        expect(sentry.captureMessage).not.toHaveBeenCalled();
      } finally {
        offline.mockRestore();
      }
    }
  );
});
