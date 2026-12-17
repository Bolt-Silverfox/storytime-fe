// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));

vi.mock('@/lib/axios', () => ({
  default: { post: mocks.post, get: mocks.get },
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: unknown; href: string }) => (
    <a href={href}>{children as never}</a>
  ),
}));
vi.mock('@/context/auth-context', () => ({
  useAuth: () => ({ registrationData: null }),
}));
vi.mock('@/components/auth/oauth-buttons', () => ({
  OAuthButtons: () => null,
}));

import {
  passwordlessConsumeService,
  passwordlessRequestService,
  passwordlessVerifyService,
} from '@/lib/services';
import MagicPage from '../auth/magic/page';
import CodePage from './code/page';
import LoginPage from './page';

const MAGIC_TOKEN = 'T'.repeat(43);

const withQueryClient = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { mutations: { retry: false } } })
      }
    >
      {ui}
    </QueryClientProvider>
  );

const passwordlessCalls = () =>
  mocks.post.mock.calls.filter(([url]) =>
    String(url).startsWith('auth/passwordless')
  );

describe('passwordless sign-in while switched off', () => {
  beforeEach(() => {
    mocks.post.mockReset();
    mocks.post.mockResolvedValue({ data: {} });
    sessionStorage.clear();
  });
  afterEach(cleanup);

  it('shows no email-me-a-code link on the login page', () => {
    render(<LoginPage />);
    expect(screen.queryByRole('link', { name: /email me a code/i })).toBeNull();
    expect(screen.getByRole('button', { name: /^login$/i })).toBeTruthy();
  });

  it('shows the code page as unavailable with no email form', () => {
    withQueryClient(<CodePage />);
    expect(
      screen.getByRole('heading', { name: /email codes are unavailable/i })
    ).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('sends no passwordless request from the services', async () => {
    await expect(passwordlessRequestService('a@b.co')).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      passwordlessVerifyService('a@b.co', '12345678')
    ).rejects.toMatchObject({ status: 404 });
    await expect(passwordlessConsumeService(MAGIC_TOKEN)).rejects.toMatchObject(
      { status: 404 }
    );
    expect(passwordlessCalls()).toEqual([]);
  });

  it('tells a sign-in link visitor to use their password without calling the backend', async () => {
    window.history.replaceState(null, '', `/auth/magic#t=${MAGIC_TOKEN}`);
    withQueryClient(<MagicPage />);
    fireEvent.click(await screen.findByRole('button', { name: /continue/i }));
    expect(
      await screen.findByRole('link', { name: /sign in with your password/i })
    ).toBeTruthy();
    expect(passwordlessCalls()).toEqual([]);
  });
});
