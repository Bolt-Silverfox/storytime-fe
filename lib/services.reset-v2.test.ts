import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const API_KEY = 'test-api-key';

type Sent = {
  url: URL;
  method?: string;
  apiKey: unknown;
  body: unknown;
};

async function loadWithServer(status: number, body: unknown) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://api.example.test');
  vi.stubEnv('NEXT_PUBLIC_API_KEY', API_KEY);
  const { default: api } = await import('./axios');
  const services = await import('./services');
  const sent: Sent[] = [];
  const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
    sent.push({
      url: new URL(api.getUri(config)),
      method: config.method,
      apiKey: config.headers.get('X-API-Key'),
      body: JSON.parse(config.data),
    });
    const response = {
      data: body,
      status,
      statusText: String(status),
      headers: {},
      config,
    };
    const validate = config.validateStatus;
    if (validate && !validate(status)) {
      const { AxiosError } = await import('axios');
      throw new AxiosError(
        `Request failed with status code ${status}`,
        'ERR_BAD_REQUEST',
        config,
        {},
        response
      );
    }
    return response;
  };
  api.defaults.adapter = adapter;
  return { services, sent };
}

const envelope = (status: number, data: unknown) => ({
  statusCode: status,
  success: true,
  data,
  message: 'ok',
});

const resetCalls = [
  {
    path: '/api/v2/auth/request-password-reset',
    body: { email: 'parent@example.test' },
    call: (s: typeof import('./services')) =>
      s.requestPasswordResetService('parent@example.test'),
  },
  {
    path: '/api/v2/auth/validate-reset-token',
    body: { email: 'parent@example.test', token: '01234567' },
    call: (s: typeof import('./services')) =>
      s.validateResetTokenService({
        email: 'parent@example.test',
        token: '01234567',
      }),
  },
  {
    path: '/api/v2/auth/reset-password',
    body: {
      email: 'parent@example.test',
      token: '01234567',
      newPassword: 'Passw0rd!x',
    },
    call: (s: typeof import('./services')) =>
      s.resetPasswordService({
        email: 'parent@example.test',
        token: '01234567',
        newPassword: 'Passw0rd!x',
      }),
  },
];

describe('password reset calls use the v2 API', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe.each(resetCalls)('$path', ({ path, body, call }) => {
    it.each([200, 201])(
      'posts the body with the API key to the v2 route and accepts %i',
      async (status) => {
        const { services, sent } = await loadWithServer(
          status,
          envelope(status, { message: 'done' })
        );

        await expect(call(services)).resolves.toEqual({ message: 'done' });

        expect(sent).toHaveLength(1);
        expect(sent[0].url.origin).toBe('https://api.example.test');
        expect(sent[0].url.pathname).toBe(path);
        expect(sent[0].method).toBe('post');
        expect(sent[0].apiKey).toBe(API_KEY);
        expect(sent[0].body).toEqual(body);
      }
    );

    it('surfaces the server message and status of a v2 error', async () => {
      const { services } = await loadWithServer(404, {
        statusCode: 404,
        success: false,
        message: 'Invalid reset token',
      });

      await expect(call(services)).rejects.toMatchObject({
        message: 'Invalid reset token',
        status: 404,
      });
    });
  });

  it('keeps email verification on the v1 route', async () => {
    const { services, sent } = await loadWithServer(
      201,
      envelope(201, { message: 'sent' })
    );

    await services.sendVerificationEmailService('parent@example.test');

    expect(sent[0].url.pathname).toBe('/api/v1/auth/send-verification');
  });
});
