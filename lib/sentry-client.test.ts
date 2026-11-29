import { createRequire } from 'node:module';
import path from 'node:path';
import {
  addBreadcrumb,
  BrowserClient,
  browserTracingIntegration,
  captureException,
  defaultStackParser,
  getIsolationScope,
  setCurrentClient,
  startSpan,
} from '@sentry/browser';
import * as Sentry from '@sentry/nextjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@sentry/nextjs', () => ({
  init: vi.fn(),
  captureRouterTransitionStart: vi.fn(),
}));

const EVENT_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const TRACE_ID = '0123456789abcdef0123456789abcdef';
const PUBLIC_KEY = '45bcefe21ed944d0f799390f13187379';
const KID_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const PARENT_EMAIL = 'parent.sentinel@example.com';

type Envelope = [Record<string, unknown>, [Record<string, unknown>, unknown][]];

let envelopes: Envelope[] = [];

const makeClient = async () => {
  vi.mocked(Sentry.init).mockClear();
  vi.resetModules();
  await import('../instrumentation-client');
  const options = vi.mocked(Sentry.init).mock.calls[0]?.[0];
  const client = new BrowserClient({
    ...options,
    dsn: 'https://abc123@o1.ingest.invalid/1',
    enabled: true,
    tracesSampleRate: 1,
    stackParser: defaultStackParser,
    integrations: [
      browserTracingIntegration({
        instrumentNavigation: false,
        instrumentPageLoad: false,
      }),
    ],
    transport: () => ({
      send: async (envelope: unknown) => {
        envelopes.push(envelope as Envelope);
        return {};
      },
      flush: async () => true,
    }),
  } as ConstructorParameters<typeof BrowserClient>[0]);
  setCurrentClient(client);
  client.init();
  return client;
};

const itemTypes = () =>
  envelopes.flatMap((envelope) => envelope[1].map((item) => item[0].type));

beforeEach(() => {
  envelopes = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sentry client wiring', () => {
  it('sends error envelopes with the original event_id and trace header', async () => {
    const client = await makeClient();
    client.captureEvent({
      event_id: EVENT_ID,
      message: `login failed for ${PARENT_EMAIL}`,
      sdkProcessingMetadata: {
        dynamicSamplingContext: {
          trace_id: TRACE_ID,
          public_key: PUBLIC_KEY,
          transaction: `/auth/kids/${KID_ID}`,
        },
      },
    });
    await client.flush(2000);

    expect(envelopes).toHaveLength(1);
    const header = envelopes[0][0] as {
      event_id: string;
      trace: Record<string, string>;
    };
    expect(header.event_id).toBe(EVENT_ID);
    expect(header.trace.trace_id).toBe(TRACE_ID);
    expect(header.trace.public_key).toBe(PUBLIC_KEY);
    expect(JSON.stringify(envelopes)).not.toContain(PARENT_EMAIL);
    expect(JSON.stringify(envelopes)).not.toContain(KID_ID);
  });

  it('runs beforeSendTransaction so email and kid ids never reach the transport', async () => {
    const client = await makeClient();
    startSpan(
      {
        name: '/verify-email',
        op: 'navigation',
        attributes: {
          'url.full': `https://web.storytimeapp.me/verify-email?email=${encodeURIComponent(PARENT_EMAIL)}`,
        },
      },
      () => {
        startSpan(
          {
            name: `GET /auth/kids/${KID_ID}`,
            op: 'http.client',
            attributes: {
              'url.full': `https://api.storytimeapp.me/auth/kids/${KID_ID}`,
            },
          },
          () => undefined
        );
      }
    );
    await client.flush(2000);

    expect(itemTypes()).toContain('transaction');
    const sent = JSON.stringify(envelopes);
    expect(sent).not.toContain(PARENT_EMAIL);
    expect(sent).not.toContain(encodeURIComponent(PARENT_EMAIL));
    expect(sent).not.toContain(KID_ID);
    expect(sent).toContain('/verify-email?[Filtered]');
  });
});

describe('SDK-collected breadcrumbs', () => {
  const SLUG = 'goldilocksandthreebears';
  const OTHER_SLUG = 'ada-and-the-moon';
  const QUERY_TOKEN = 'tok-Kq7Lm';
  type Crumb = {
    category?: string;
    message?: string;
    data?: Record<string, unknown>;
  };

  beforeEach(() => {
    getIsolationScope().clearBreadcrumbs();
  });

  const send = async (crumb: Crumb & { type?: string }) => {
    const client = await makeClient();
    addBreadcrumb(crumb);
    captureException(new Error('boom'));
    await client.flush(2000);
    const event = envelopes
      .flatMap((envelope) => envelope[1])
      .find(([header]) => header.type === 'event')?.[1] as
      | { breadcrumbs?: Crumb[] }
      | undefined;
    expect(event).toBeDefined();
    return {
      crumbs: event?.breadcrumbs ?? [],
      sent: JSON.stringify(envelopes),
    };
  };

  it.each(['xhr', 'fetch'])(
    'normalises story identifiers and drops the query string in a %s breadcrumb',
    async (category) => {
      const { crumbs, sent } = await send({
        type: 'http',
        category,
        data: {
          method: 'GET',
          url: `https://api.storytimeapp.me/api/v1/stories/${SLUG}?token=${QUERY_TOKEN}`,
          status_code: 500,
        },
      });

      expect(crumbs).toHaveLength(1);
      expect(crumbs[0]).toMatchObject({
        category,
        data: { url: '/api/v1/stories/:id', status_code: 500 },
      });
      expect(sent).not.toContain(SLUG);
      expect(sent).not.toContain(QUERY_TOKEN);
    }
  );

  it('replaces an unparseable breadcrumb URL instead of passing it through', async () => {
    const { crumbs, sent } = await send({
      type: 'http',
      category: 'xhr',
      data: { method: 'GET', url: { secret: SLUG }, status_code: 500 },
    });

    expect(crumbs).toHaveLength(1);
    expect(crumbs[0].data?.url).toBe('[omitted]');
    expect(sent).not.toContain(SLUG);
  });

  it('normalises both story URLs in a navigation breadcrumb', async () => {
    const { crumbs, sent } = await send({
      category: 'navigation',
      data: {
        from: `/story/${OTHER_SLUG}?utm=${QUERY_TOKEN}`,
        to: `/story/${SLUG}`,
      },
    });

    expect(crumbs).toHaveLength(1);
    expect(crumbs[0]).toMatchObject({
      category: 'navigation',
      data: { from: '/story/:id', to: '/story/:id' },
    });
    expect(sent).not.toContain(SLUG);
    expect(sent).not.toContain(OTHER_SLUG);
    expect(sent).not.toContain(QUERY_TOKEN);
  });

  it('keeps a breadcrumb that is neither HTTP nor navigation unchanged', async () => {
    const { crumbs } = await send({
      category: 'ui.click',
      message: 'button.play',
    });

    expect(crumbs).toHaveLength(1);
    expect(crumbs[0]).toMatchObject({
      category: 'ui.click',
      message: 'button.play',
    });
  });
});

describe('SDK-collected request headers', () => {
  const SLUG = 'ada-and-the-moon';

  it.each([
    ['an error event', 'event'],
    ['a transaction', 'transaction'],
  ] as const)(
    'reduces the page URL on %s to its route',
    async (_label, kind) => {
      const client = await makeClient();
      const request = {
        url: `https://web.storytimeapp.me/story/${SLUG}?utm=tok-Kq7Lm`,
        headers: { 'User-Agent': 'unit-test-agent' },
      };
      if (kind === 'event') {
        client.captureEvent({ message: 'boom', request });
      } else {
        client.captureEvent({
          type: 'transaction',
          transaction: '/dashboard',
          request,
        });
      }
      await client.flush(2000);

      const sent = JSON.stringify(envelopes);
      expect(sent).not.toContain(SLUG);
      expect(sent).not.toContain('tok-Kq7Lm');
      expect(sent).toContain('/story/:id');
      expect(sent).toContain('unit-test-agent');
    }
  );

  it.each([
    ['an error event', 'event'],
    ['a transaction', 'transaction'],
  ] as const)(
    'removes the Referer header, in any casing, from %s',
    async (_label, kind) => {
      const client = await makeClient();
      const request = {
        url: 'https://web.storytimeapp.me/dashboard',
        headers: {
          Referer: `https://web.storytimeapp.me/story/${SLUG}`,
          referer: `https://web.storytimeapp.me/story/${SLUG}`,
          'User-Agent': 'unit-test-agent',
        },
      };
      if (kind === 'event') {
        client.captureEvent({ message: 'boom', request });
      } else {
        client.captureEvent({
          type: 'transaction',
          transaction: '/dashboard',
          request,
        });
      }
      await client.flush(2000);

      const sent = JSON.stringify(envelopes);
      expect(sent).not.toContain(SLUG);
      expect(sent).toContain('unit-test-agent');
    }
  );
});

describe('instrumentation options', () => {
  it('passes traceLifecycle static to Sentry.init', async () => {
    await makeClient();
    const options = vi.mocked(Sentry.init).mock.calls[0]?.[0] as unknown as {
      traceLifecycle?: string;
    };
    expect(options.traceLifecycle).toBe('static');
  });
});

describe('sentry package alignment', () => {
  const require = createRequire(import.meta.url);
  const versionOf = (name: string, from?: string) =>
    require(
      require.resolve(
        `${name}/package.json`,
        from ? { paths: [from] } : undefined
      )
    ).version as string;

  it('uses the same @sentry/browser as @sentry/nextjs', () => {
    const nextjsDir = path.dirname(
      require.resolve('@sentry/nextjs/package.json')
    );
    expect(versionOf('@sentry/browser')).toBe(
      versionOf('@sentry/browser', nextjsDir)
    );
    expect(versionOf('@sentry/browser')).toBe(versionOf('@sentry/nextjs'));
  });
});
