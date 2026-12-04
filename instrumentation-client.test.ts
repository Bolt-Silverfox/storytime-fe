import * as Sentry from '@sentry/nextjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { configureLogger, logger } from '@/lib/logger';
import './instrumentation-client';

vi.mock('@sentry/nextjs', () => ({
  init: vi.fn(),
  captureRouterTransitionStart: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
  getClient: vi.fn(() => undefined),
}));

type Crumb = { category?: string; message?: string };
const options = vi.mocked(Sentry.init).mock.calls[0][0] as {
  beforeBreadcrumb: (
    crumb: Crumb,
    hint?: { input?: unknown[]; level?: string }
  ) => Crumb | null;
};

describe('beforeBreadcrumb', () => {
  beforeEach(() => {
    configureLogger({ environment: 'development' });
  });

  it("drops the logger's console breadcrumb and keeps a raw console call made during it", () => {
    const kept: (Crumb | null)[] = [];
    vi.spyOn(console, 'error').mockImplementationOnce((...args: unknown[]) => {
      kept.push(
        options.beforeBreadcrumb(
          { category: 'console' },
          { input: args, level: 'error' }
        )
      );
      kept.push(
        options.beforeBreadcrumb(
          { category: 'console', message: 'raw error' },
          { input: ['raw error'], level: 'error' }
        )
      );
    });
    logger.error('Failed to fetch kids', new Error('e'));
    expect(kept).toEqual([null, { category: 'console', message: 'raw error' }]);
  });

  it('keeps a raw call at another level that repeats the logger arguments', () => {
    const kept: (Crumb | null)[] = [];
    vi.spyOn(console, 'warn').mockImplementationOnce((...args: unknown[]) => {
      kept.push(
        options.beforeBreadcrumb(
          { category: 'console', message: 'mirrored' },
          { input: args, level: 'error' }
        )
      );
      kept.push(
        options.beforeBreadcrumb(
          { category: 'console' },
          { input: args, level: 'warn' }
        )
      );
    });
    logger.warn('Failed to fetch kids');
    expect(kept).toEqual([{ category: 'console', message: 'mirrored' }, null]);
  });

  it('keeps console breadcrumbs without a hint and every other category', () => {
    expect(options.beforeBreadcrumb({ category: 'console' })).toEqual({
      category: 'console',
    });
    expect(
      options.beforeBreadcrumb({ category: 'log' }, { input: ['x'] })
    ).toEqual({ category: 'log' });
  });
});
