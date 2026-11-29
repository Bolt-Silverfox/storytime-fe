import * as Sentry from '@sentry/nextjs';
import { breadcrumbUrl, isLoggerConsoleCall } from '@/lib/logger';
import { beforeSend, beforeSendTransaction } from '@/lib/sentry-scrub';

// The browser SDK adds the page URL and Referer to the event's request, which
// can carry a story slug or query string; the scrubber leaves them alone, so
// the Referer is dropped and the URL reduced to its route before scrubbing.
const withSafeRequest = <
  T extends {
    request?: { url?: string; headers?: Record<string, unknown> };
  },
>(
  event: T
): T => {
  const { request } = event;
  if (!request) {
    return event;
  }
  return {
    ...event,
    request: {
      ...request,
      ...(request.url === undefined ? {} : { url: breadcrumbUrl(request.url) }),
      ...(request.headers && {
        headers: Object.fromEntries(
          Object.entries(request.headers).filter(
            ([name]) => name.toLowerCase() !== 'referer'
          )
        ),
      }),
    },
  };
};

// Client-side-only Sentry. We deliberately do NOT add the server/edge
// instrumentation (instrumentation.ts + sentry.server/edge.config): under
// Next.js 16 + Turbopack the OpenTelemetry-based server hook fails to resolve
// `require-in-the-middle` and 500s every SSR request. Browser error + tracing
// capture is the gap for this frontend; server errors are covered by the
// storytime-be Sentry project.
Sentry.init({
  dsn:
    process.env.NEXT_PUBLIC_SENTRY_DSN ??
    'https://45bcefe21ed944d0f799390f13187379@o4510959000616960.ingest.us.sentry.io/4511937209630725',
  environment:
    process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? process.env.NODE_ENV,
  // Only report from real deployments, not local dev.
  enabled: process.env.NODE_ENV === 'production',
  // Light performance sampling; errors are always captured.
  tracesSampleRate: 0.1,
  traceLifecycle: 'static',
  beforeSend: (event, hint) => beforeSend(withSafeRequest(event), hint),
  beforeSendTransaction: (event, hint) =>
    beforeSendTransaction(withSafeRequest(event), hint),
  // The logger records its own breadcrumb for warn/error; drop the duplicate
  // that Sentry's console integration would add for the logger's console write.
  // Matched by console level and exact arguments, so raw console.* calls are kept.
  // The SDK's own xhr/fetch and navigation breadcrumbs carry full URLs, which
  // can hold a story slug or query string, so each is reduced to its route.
  beforeBreadcrumb: (breadcrumb, hint) => {
    if (
      breadcrumb.category === 'console' &&
      isLoggerConsoleCall(hint?.input, hint?.level)
    ) {
      return null;
    }
    if (breadcrumb.type === 'http' && breadcrumb.data) {
      return {
        ...breadcrumb,
        data: { ...breadcrumb.data, url: breadcrumbUrl(breadcrumb.data.url) },
      };
    }
    if (breadcrumb.category === 'navigation' && breadcrumb.data) {
      const { data } = breadcrumb;
      return {
        ...breadcrumb,
        data: {
          ...data,
          ...('from' in data && { from: breadcrumbUrl(data.from) }),
          ...('to' in data && { to: breadcrumbUrl(data.to) }),
        },
      };
    }
    return breadcrumb;
  },
});

// Instruments App Router client-side navigations for tracing.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
