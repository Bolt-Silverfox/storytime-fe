import * as Sentry from '@sentry/nextjs';

/**
 * App logger. Mirrors storytime-mobile `utils/logger.ts`:
 *
 *   debug / info  dev console only; silent in production
 *   warn          console + Sentry breadcrumb (never an issue)
 *   error         console + Sentry issue (captureException / captureMessage)
 *
 * `error(..., { expected: true })` downgrades to warn, so conditions we expect
 * in normal operation (401 session expiry, 429, guest quota 403, aborted
 * requests, offline) leave a breadcrumb instead of paging Sentry.
 *
 * Nothing the caller or a thrown value supplies is forwarded as free text:
 * messages come from LOG_MESSAGES, context keeps only CONTEXT_RULES keys with
 * values of a fixed shape, and thrown values are reduced to their structure.
 */

export const LOG_MESSAGES = [
  'Error clearing selected mode from localStorage',
  'Error getting selected mode from localStorage',
  'Error parsing user data from localStorage',
  'Error playing audio',
  'Error setting selected mode to localStorage',
  'Failed to delete push token',
  'Failed to fetch daily challenges',
  'Failed to fetch kids',
  'Failed to fetch voices',
  'Failed to initialize Firebase messaging',
  'Failed to load voices',
  'Failed to play voice preview',
  'Failed to prepare story',
  'Failed to remove favorite',
  'Failed to request push permission/token',
  'Failed to subscribe to foreground push',
  'Failed to update favorite',
] as const;

export type LogMessage = (typeof LOG_MESSAGES)[number];
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogContext {
  route?: string;
  method?: string;
  status?: number;
  errorCode?: string | number;
  durationMs?: number;
  /** Console only: Sentry's scrubber would rewrite a UUID to :id. */
  requestId?: string;
  attempt?: number;
}

export interface LogOptions {
  /** Expected, recoverable failure: logged at warn (breadcrumb), not error. 'auto' applies isExpectedFailure to the values the report uses. */
  expected?: boolean | 'auto';
  tags?: LogContext;
  context?: LogContext;
}

type Environment = 'development' | 'production' | 'test';

const config: { environment?: Environment } = {};

/** Override the detected environment. Intended for tests. */
export function configureLogger(next: { environment?: Environment }): void {
  config.environment = next.environment;
  lastOutageEvent.clear();
}

function currentEnvironment(): Environment {
  if (config.environment) {
    return config.environment;
  }
  const env = process.env.NODE_ENV;
  return env === 'development' || env === 'test' ? env : 'production';
}

const REDACTED = '[REDACTED]';
const OMITTED = '[omitted]';
const UNREADABLE = '[unreadable]';
const UNLISTED = '[unlisted message]';
const TRUNCATED = '[truncated]';
const CIRCULAR = '[circular]';
const THREW = Symbol('threw');

function safeRead<T, F>(read: () => T, fallback: F): T | F {
  try {
    return read();
  } catch {
    return fallback;
  }
}

const isShort = (value: unknown, max = 64): value is string =>
  typeof value === 'string' && value.length <= max;

const LISTED = new Set<unknown>(LOG_MESSAGES);
const listedMessage = (message: unknown): string =>
  isShort(message) && LISTED.has(message) ? message : UNLISTED;

const ROUTES = `
  auth/apple auth/google auth/change-password auth/kids/:id auth/link/apple
  auth/link/google auth/linked-accounts auth/login auth/logout auth/magic
  auth/refresh auth/refresh-token auth/register auth/passwordless/request
  auth/request-password-reset auth/reset-password/:id auth/send-verification
  auth/validate-reset-token auth/verify-email auth/verify/:id
  auth/unlink/google auth/unlink/apple avatars/system devices/register
  guest/history guest/quota guest/session guest/stories/:id/audio/:id
  help-support/feedback notifications/mark-all-read
  notification-preferences/users/:id notification-preferences/:id
  parent-favorites/:id stories/categories stories/user/library/completed
  stories/user/library/continue-reading stories/user/progress
  stories/user/quota stories/daily-challenge/kid/:id stories/:id/audio
  user/me/avatar user/me/upload-avatar users/:id voice/access
  voice/available voice/preferred voice/story/audio/batch invite/:id
  reset-password/:id kids/:id progress/:id story/:id login/code
  register/setup/success register/setup/voice forgot-password/verify
  create-new-password/success verify-email dashboard/ai-voice
  dashboard/notification dashboard/personal-settings
  dashboard/security-settings favorites library contact privacy-policy faq
  about terms-and-conditions stories kids notifications devices
  parent-favorites auth/kids guest/stories/:id guest/stories/:id/audio user/me
  stories/:id story
`;

interface RouteNode {
  fixed: Map<string, RouteNode>;
  param?: RouteNode;
  complete: boolean;
}

const routeNode = (): RouteNode => ({ fixed: new Map(), complete: false });

const ROUTE_TREE = routeNode();
for (const route of ROUTES.split(/\s+/).filter(Boolean)) {
  let node = ROUTE_TREE;
  for (const seg of route.split('/')) {
    if (seg === ':id') {
      node.param ??= routeNode();
      node = node.param;
    } else {
      const next = node.fixed.get(seg) ?? routeNode();
      node.fixed.set(seg, next);
      node = next;
    }
  }
  node.complete = true;
}
ROUTE_TREE.complete = true;

function longestRoute(
  node: RouteNode,
  words: string[],
  at: number
): string[] | undefined {
  let best: string[] | undefined = node.complete ? [] : undefined;
  if (at >= words.length) {
    return best;
  }
  const branches: [RouteNode | undefined, string][] = [
    [node.fixed.get(words[at]), words[at]],
    [words[at] === '' ? undefined : node.param, ':id'],
  ];
  for (const [next, shown] of branches) {
    const rest = next && longestRoute(next, words, at + 1);
    if (rest && (!best || rest.length + 1 > best.length)) {
      best = [shown, ...rest];
    }
  }
  return best;
}

const MAX_SEGMENTS = 20;
const MAX_URL = 4_000;
const RELATIVE_BASE = 'http://relative.invalid';
const RELATIVE_ORIGIN = new URL(RELATIVE_BASE).origin;
const HAS_SCHEME = /^[a-z][a-z\d+.-]*:/i;

const decodeSegment = (seg: string) =>
  safeRead(() => decodeURIComponent(seg), ':id');

/** Words stay readable only within the longest known route the path starts with; every other segment becomes ":id". */
function routeWords(pathname: string): { prefix: string[]; rest: string[] } {
  const path = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const words = path
    .split('/', MAX_SEGMENTS + 1)
    .slice(1)
    .map(decodeSegment);
  const prefix = words[0] === 'api' && words[1] === 'v1' ? ['api', 'v1'] : [];
  return { prefix, rest: words.slice(prefix.length) };
}

function normalisePath(pathname: string, keepPrefix = true): string {
  const { prefix, rest } = routeWords(pathname);
  const route = longestRoute(ROUTE_TREE, rest, 0) ?? [];
  const shown = rest.map((word, i) => route[i] ?? (word && ':id'));
  return `/${[...(keepPrefix ? prefix : []), ...shown].join('/')}`;
}

function parseUrl(raw: unknown): URL | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const bounded = raw.slice(0, MAX_URL);
  return bounded.trim() === ''
    ? undefined
    : safeRead(() => new URL(bounded, RELATIVE_BASE), undefined);
}

function isRegisteredUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length > MAX_URL) {
    return false;
  }
  const url = parseUrl(raw);
  if (
    !url ||
    (!HAS_SCHEME.test(raw) && url.origin !== RELATIVE_ORIGIN) ||
    url.pathname.split('/').length > MAX_SEGMENTS + 1
  ) {
    return false;
  }
  const { rest } = routeWords(url.pathname);
  return (
    rest.length > 0 && longestRoute(ROUTE_TREE, rest, 0)?.length === rest.length
  );
}

function urlPath(raw: unknown): string | undefined {
  const url = parseUrl(raw);
  return url && normalisePath(url.pathname);
}

/** The route-normalised path of a request URL, with no origin, query or fragment. */
export function breadcrumbUrl(raw: unknown): string {
  return urlPath(raw) ?? OMITTED;
}

function apiRoute(raw: unknown): string | undefined {
  const url = parseUrl(raw);
  return url && normalisePath(url.pathname, false);
}

const HTTP_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

const isHttpStatus = (s: unknown): s is number =>
  Number.isInteger(s) && (s as number) >= 100 && (s as number) <= 599;

const isSmallCount = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) >= 0 && (v as number) < 1_000;

const ERROR_CODES = new Set([
  'ERR_NETWORK',
  'ERR_CANCELED',
  'ERR_BAD_REQUEST',
  'ERR_BAD_RESPONSE',
  'ERR_BAD_OPTION',
  'ERR_BAD_OPTION_VALUE',
  'ERR_DEPRECATED',
  'ERR_FR_TOO_MANY_REDIRECTS',
  'ERR_INVALID_URL',
  'ERR_NOT_SUPPORT',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'messaging/permission-blocked',
  'messaging/permission-default',
  'messaging/unsupported-browser',
  'messaging/failed-service-worker-registration',
  'messaging/token-subscribe-failed',
  'messaging/token-unsubscribe-failed',
  'messaging/token-update-failed',
  'messaging/invalid-vapid-key',
  'app/no-app',
  'app/duplicate-app',
  'installations/request-failed',
]);
const NUMERIC_CODES = new Set([
  400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 504,
]);

const APP_CODES = new Set([
  'STORY_LIMIT_EXCEEDED',
  'ACCOUNT_EXISTS_LINK_REQUIRED',
]);
const UNREGISTERED = '[unregistered]';

const isRegisteredCode = (code: unknown): code is string | number =>
  typeof code === 'string'
    ? isShort(code) && (ERROR_CODES.has(code) || APP_CODES.has(code))
    : typeof code === 'number' && NUMERIC_CODES.has(code);
const UUID =
  /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

type Rule = (value: unknown) => string | number | undefined;

const CONTEXT_RULES: Record<keyof LogContext, Rule> = {
  route: urlPath,
  method: (v) =>
    isShort(v, 7) && HTTP_METHODS.has(v.toUpperCase())
      ? v.toUpperCase()
      : undefined,
  status: (v) => (isHttpStatus(v) ? v : undefined),
  errorCode: (v) => (isRegisteredCode(v) ? v : UNREGISTERED),
  durationMs: (v) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined,
  requestId: (v) => (isShort(v, 36) && UUID.test(v) ? v : undefined),
  attempt: (v) => (isSmallCount(v) ? v : undefined),
};
const CONTEXT_KEYS = Object.keys(CONTEXT_RULES) as (keyof LogContext)[];

function cleanContext(context: unknown): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  const isRecord = safeRead(
    () => !!context && typeof context === 'object' && !Array.isArray(context),
    false
  );
  if (!isRecord) {
    return out;
  }
  const source = context as Record<string, unknown>;
  for (const key of CONTEXT_KEYS) {
    if (!safeRead(() => Object.hasOwn(source, key), false)) {
      continue;
    }
    const value = safeRead(() => source[key], undefined);
    out[key] = safeRead(() => CONTEXT_RULES[key](value), undefined) ?? REDACTED;
  }
  return out;
}

const MAX_TAG_VALUE = 200;

function cleanTags(tags: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(cleanContext(tags)).map(([key, value]) => [
      key,
      String(value).slice(0, MAX_TAG_VALUE),
    ])
  );
}

const STATUS_MESSAGE = /^Request failed with status code [1-5]\d\d$/;
const TIMEOUT_MESSAGE = /^timeout of \d{1,9}ms exceeded$/;
const TIMED_OUT = 'Request timed out';
const LIBRARY_MESSAGES = [
  STATUS_MESSAGE,
  /^(?:Network Error|canceled|Failed to fetch|Load failed|No response from server|Unexpected error)$/,
  /^NetworkError when attempting to fetch resource\.$/,
  /^(?:The user aborted a request|The operation was aborted|signal is aborted without reason)\.?$/,
];
const libraryMessage = (text: string): string =>
  text.length <= 120 && LIBRARY_MESSAGES.some((re) => re.test(text))
    ? text
    : OMITTED;

const CLIENT_TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT']);
const isClientTimeout = (snapshot: Readonly<Snapshot>, text: string) =>
  snapshot.isHttp &&
  snapshot.status === undefined &&
  isShort(snapshot.code) &&
  CLIENT_TIMEOUT_CODES.has(snapshot.code) &&
  text.length <= 120 &&
  TIMEOUT_MESSAGE.test(text);

const ERROR_NAMES = new Set([
  'Error',
  'AggregateError',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'DOMException',
  'AbortError',
  'TimeoutError',
  'NetworkError',
  'NotAllowedError',
  'NotFoundError',
  'NotReadableError',
  'NotSupportedError',
  'InvalidStateError',
  'QuotaExceededError',
  'SecurityError',
  'UnknownError',
  'AxiosError',
  'CanceledError',
  'FirebaseError',
  'ChunkLoadError',
  'ZodError',
]);
const NUMERIC_FIELDS = {
  errno: (v: number) => Number.isInteger(v) && Math.abs(v) <= 4_095,
  lineNumber: (v: number) => Number.isInteger(v) && v >= 0 && v <= 9_999_999,
  columnNumber: (v: number) => Number.isInteger(v) && v >= 0 && v <= 9_999_999,
};
const NUMERIC_KEYS = Object.keys(
  NUMERIC_FIELDS
) as (keyof typeof NUMERIC_FIELDS)[];

const MAX_FRAMES = 30;
const MAX_FRAME_LINE = 1_000;
const MAX_HEADER = 2_000;
const MAX_STACK = 64_000;
const FRAME_LOCATION = /^(\S{1,800}?):(\d{1,7}):(\d{1,7})$/;
const V8_CALL =
  /^\s*at ((?:async |new )?[\w$.<>[\]]{1,120})(?: \[as [\w$]{1,60}\])? \((.{1,1700})\)$/;
const V8_BARE = /^\s*at (async )?(\S{1,820})$/;
const V8_EVAL = /^eval at [\w$.<>[\]]{1,120} \((\S{1,820})\), \S{1,820}$/;
const COMBINATOR_FRAME =
  /^\s*at (async )?Promise\.(all|allSettled|any) \(index (\d{1,7})\)$/;
const GECKO_FRAME =
  /^((?:global|eval|module) code|[\w$.<>/[\]*]{0,120})@(\S{0,820})$/;
const NATIVE_FRAME = /^(?:[\w$.<>/[\]*]{0,120}(@))?\[native code\]$/;
const FILE_NAME = /^[\w.-]{1,100}$/;
const BUILD_PATH =
  /^(?:webpack-internal:\/\/\/|(?:file:\/\/)?(?:[A-Za-z]:)?[^?#]*[\\/]\.next[\\/])/;
const EXTERNAL = '[external]';
const BUILD_ASSET = /^\/_next\/static\/[\w./-]{1,300}$/;
const PUBLIC_SCRIPTS = new Set(['/firebase-messaging-sw.js']);

const isAppOrigin = (origin: string) =>
  safeRead(
    () => typeof window !== 'undefined' && window.location.origin === origin,
    false
  );

function webLocation(file: string): string | undefined {
  const url = parseUrl(file);
  if (!(url && /^https?:$/.test(url.protocol))) {
    return undefined;
  }
  if (!isAppOrigin(url.origin)) {
    return EXTERNAL;
  }
  const path =
    BUILD_ASSET.test(url.pathname) || PUBLIC_SCRIPTS.has(url.pathname)
      ? url.pathname
      : normalisePath(url.pathname);
  return `${url.origin}${path}`;
}

function frameLocation(location: string): string | undefined {
  if (location === '<anonymous>' || location === 'native') {
    return location;
  }
  const m = FRAME_LOCATION.exec(location);
  if (!m) {
    return undefined;
  }
  const [, file, line, column] = m;
  if (/^https?:\/\//i.test(file)) {
    const web = webLocation(file);
    return web && `${web}:${line}:${column}`;
  }
  const name = file.split(/[?#]/)[0].split(/[\\/]/).at(-1) ?? '';
  const trusted = BUILD_PATH.test(file) && FILE_NAME.test(name);
  return `${trusted ? name : EXTERNAL}:${line}:${column}`;
}

function stackFrame(line: string): string | undefined {
  if (line.length > MAX_FRAME_LINE) {
    return undefined;
  }
  const native = NATIVE_FRAME.exec(line);
  if (native) {
    return `${native[1] ?? ''}[native code]`;
  }
  const combinator = COMBINATOR_FRAME.exec(line);
  if (combinator) {
    const [, isAsync = '', method, index] = combinator;
    return `    at ${isAsync}Promise.${method} (index ${index})`;
  }
  const call = V8_CALL.exec(line);
  if (call) {
    const [, fn, place] = call;
    const location = frameLocation(V8_EVAL.exec(place)?.[1] ?? place);
    const isAsync = fn.startsWith('async ') ? 'async ' : '';
    return location === undefined ? undefined : `    at ${isAsync}${location}`;
  }
  const bare = V8_BARE.exec(line);
  if (bare) {
    const [, isAsync = '', place] = bare;
    const location = frameLocation(place);
    return location === undefined ? undefined : `    at ${isAsync}${location}`;
  }
  const gecko = GECKO_FRAME.exec(line);
  if (gecko) {
    const location = frameLocation(gecko[2]);
    if (location === undefined) {
      return undefined;
    }
    return /^https?:\/\//.test(location)
      ? `@${location}`
      : `    at ${location}`;
  }
  return undefined;
}

function oversizedHeader(name: unknown, message: unknown): boolean {
  return (
    typeof name === 'string' &&
    (message === undefined || typeof message === 'string') &&
    name.length + (message?.length ?? 0) + 2 > MAX_HEADER
  );
}

function headerEnd(stack: string, name: unknown, message: unknown): number {
  if (typeof name !== 'string') {
    return -1;
  }
  if (message !== undefined && typeof message !== 'string') {
    return -1;
  }
  if (oversizedHeader(name, message)) {
    return -1;
  }
  const expected = !message ? name : name ? `${name}: ${message}` : message;
  const next = stack.charAt(expected.length);
  return stack.startsWith(expected) &&
    (next === '' || next === '\n' || next === '\r')
    ? expected.length
    : -1;
}

function stackFrames(
  stack: string,
  name: unknown,
  message: unknown,
  header: string
): string {
  const headerAt = headerEnd(stack, name, message);
  if (headerAt === -1 && oversizedHeader(name, message)) {
    return header;
  }
  const headed = headerAt !== -1;
  const firstLine = stack.slice(0, MAX_FRAME_LINE + 1).split(/\r?\n/, 1)[0];
  if (!headed && stackFrame(firstLine) === undefined) {
    return header;
  }
  const bodyStart = headed ? headerAt : 0;
  const lines = stack.slice(bodyStart, bodyStart + MAX_STACK).split(/\r?\n/);
  const frames: string[] = [];
  for (const line of headed ? lines.slice(1) : lines) {
    const frame = stackFrame(line);
    if (frame === undefined) {
      break;
    }
    frames.push(frame);
    if (frames.length >= MAX_FRAMES) {
      break;
    }
  }
  return [...(headed ? [header] : []), ...frames].join('\n');
}

interface HttpFields {
  errorCode?: string;
  status?: number;
  method?: string;
  path?: string;
}

interface Snapshot {
  isError: boolean;
  isHttp: boolean;
  name: unknown;
  message: unknown;
  stack: unknown;
  code: unknown;
  status?: number;
  numbers: Partial<Record<keyof typeof NUMERIC_FIELDS, number>>;
  cause: unknown;
  members: typeof THREW | unknown[] | undefined;
  memberCount?: number;
  method: unknown;
  url: unknown;
}

function readMembers(
  source: Record<string, unknown>
): Pick<Snapshot, 'members' | 'memberCount'> {
  const errors = safeRead(() => source.errors, THREW);
  const isArray = safeRead(() => Array.isArray(errors), THREW);
  if (errors === THREW || isArray === THREW) {
    return { members: THREW };
  }
  if (!isArray) {
    return { members: undefined };
  }
  const list = errors as unknown[];
  const length = safeRead(() => list.length, undefined);
  if (!(Number.isInteger(length) && (length as number) >= 0)) {
    return { members: THREW };
  }
  return {
    members: Array.from(
      { length: Math.min(length as number, MAX_RECORDS) },
      (_, i) => safeRead(() => list[i], undefined)
    ),
    memberCount: Math.min(length as number, MAX_MEMBER_COUNT),
  };
}

const PLATFORM_NAME_GETTER = safeRead(
  () =>
    typeof DOMException === 'function'
      ? Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')?.get
      : undefined,
  undefined
);

const MAX_MEMBER_COUNT = 1_000_000;

function isDataProperty(value: object, key: string): boolean {
  let node: object | null = value;
  for (let hops = 0; node && hops < 32; hops++) {
    const owner: object = node;
    const desc = safeRead(
      () => Object.getOwnPropertyDescriptor(owner, key),
      THREW
    );
    if (desc === THREW) {
      return false;
    }
    if (desc) {
      return 'value' in desc;
    }
    const next = safeRead(
      () => Object.getPrototypeOf(owner) as object | null,
      THREW
    );
    if (next === THREW) {
      return false;
    }
    node = next;
  }
  return node === null;
}

function readName(value: object): { name: unknown; isData: boolean } {
  let node: object | null = value;
  for (let hops = 0; node && hops < 32; hops++) {
    const owner: object = node;
    const desc = safeRead(
      () => Object.getOwnPropertyDescriptor(owner, 'name'),
      THREW
    );
    if (desc === THREW) {
      return { name: undefined, isData: false };
    }
    if (desc && 'value' in desc) {
      return { name: desc.value, isData: true };
    }
    if (desc) {
      const getter = desc.get;
      return getter && getter === PLATFORM_NAME_GETTER
        ? { name: safeRead(() => getter.call(value), undefined), isData: true }
        : { name: undefined, isData: false };
    }
    const next = safeRead(
      () => Object.getPrototypeOf(owner) as object | null,
      THREW
    );
    if (next === THREW) {
      return { name: undefined, isData: false };
    }
    node = next;
  }
  return { name: undefined, isData: node === null };
}

function readSnapshot(value: object): Readonly<Snapshot> {
  const source = value as Record<string, unknown>;
  const isError = safeRead(() => value instanceof Error, false);
  const isHttp = safeRead(
    () =>
      source.isAxiosError === true ||
      ('config' in value && 'response' in value),
    false
  );
  const response = safeRead(() => source.response, undefined);
  const nested =
    response && typeof response === 'object'
      ? safeRead(() => (response as { status?: unknown }).status, undefined)
      : undefined;
  const config = isHttp ? safeRead(() => source.config, undefined) : undefined;
  const request =
    config && typeof config === 'object'
      ? (config as { url?: unknown; method?: unknown })
      : undefined;
  const method = request && safeRead(() => request.method, undefined);
  const url = request && safeRead(() => request.url, undefined);
  const code = safeRead(() => source.code, undefined);
  const status = [
    () => nested,
    () => safeRead(() => source.status, undefined),
    () => safeRead(() => source.statusCode, undefined),
  ].reduce<unknown>(
    (found, next) => (isHttpStatus(found) ? found : next()),
    undefined
  );
  const numbers: Snapshot['numbers'] = {};
  for (const key of NUMERIC_KEYS) {
    const prop = safeRead(() => source[key], undefined);
    if (typeof prop === 'number' && NUMERIC_FIELDS[key](prop)) {
      numbers[key] = prop;
    }
  }
  const { name, isData } = readName(value);
  const messageIsData = isDataProperty(value, 'message');
  const message = safeRead(() => source.message, THREW);
  const { members, memberCount } = readMembers(source);
  const textFields =
    (typeof name === 'string' || name === undefined) &&
    (typeof message === 'string' || message === undefined);
  return Object.freeze({
    isError,
    isHttp,
    name,
    message,
    stack:
      isError && isData && messageIsData && textFields
        ? safeRead(() => source.stack, undefined)
        : undefined,
    code,
    status: isHttpStatus(status) ? status : undefined,
    numbers,
    cause: safeRead(() => source.cause, THREW),
    members,
    memberCount,
    method,
    url,
  });
}

function httpFields(snapshot: Readonly<Snapshot>): HttpFields {
  const fields: HttpFields = {};
  if (typeof snapshot.code === 'string' && isRegisteredCode(snapshot.code)) {
    fields.errorCode = snapshot.code;
  }
  if (snapshot.status !== undefined) {
    fields.status = snapshot.status;
  }
  const method = CONTEXT_RULES.method(snapshot.method);
  if (typeof method === 'string') {
    fields.method = method;
  }
  const path = apiRoute(snapshot.url);
  if (path) {
    fields.path = path;
  }
  return fields;
}

const MAX_DEPTH = 4;
const MAX_RECORDS = 12;

interface Walk {
  records: number;
  active: WeakSet<object>;
  errors: WeakSet<object>;
  http: WeakMap<object, HttpFields>;
  snapshots: WeakMap<object, Readonly<Snapshot>>;
  sources: WeakMap<object, Readonly<Snapshot>>;
}

type Thrown = string | Record<string, unknown> | unknown[];

function cleanThrown(value: unknown, depth: number, walk: Walk): Thrown {
  if (typeof value === 'string') {
    return libraryMessage(value);
  }
  if (!value || typeof value !== 'object') {
    return OMITTED;
  }
  if (walk.active.has(value)) {
    return CIRCULAR;
  }
  if (depth > MAX_DEPTH || walk.records >= MAX_RECORDS) {
    return TRUNCATED;
  }
  walk.records++;
  walk.active.add(value);
  try {
    let snapshot = walk.sources.get(value);
    if (snapshot === undefined) {
      snapshot = readSnapshot(value);
      walk.sources.set(value, snapshot);
    }
    return cleanRecord(snapshot, depth, walk);
  } finally {
    walk.active.delete(value);
  }
}

function cleanRecord(
  snapshot: Readonly<Snapshot>,
  depth: number,
  walk: Walk
): Record<string, unknown> {
  const { isError, isHttp, name, message, stack, code, cause, members } =
    snapshot;
  const record: Record<string, unknown> = {};
  if (isShort(name) && ERROR_NAMES.has(name)) {
    record.name = name;
  } else if (isError || isHttp) {
    record.name = isError ? 'Error' : 'AxiosError';
  }
  if (typeof message === 'string' && isHttp && STATUS_MESSAGE.test(message)) {
    record.message =
      snapshot.status === undefined
        ? UNLISTED
        : `Request failed with status code ${snapshot.status}`;
  } else if (
    typeof message === 'string' &&
    isClientTimeout(snapshot, message)
  ) {
    record.message = TIMED_OUT;
  } else if (typeof message === 'string') {
    record.message = libraryMessage(message);
  } else if (isError || message === THREW) {
    record.message = message === undefined ? '' : UNREADABLE;
  }
  if (typeof stack === 'string' && stack) {
    record.stack = stackFrames(
      stack,
      name,
      message,
      `${record.name}: ${record.message}`
    );
  }
  if (isRegisteredCode(code)) {
    record.code = code;
  }
  Object.assign(
    record,
    snapshot.numbers,
    snapshot.status === undefined ? {} : { status: snapshot.status }
  );
  if (cause === THREW) {
    record.cause = UNREADABLE;
  } else if (cause !== undefined) {
    record.cause = cleanThrown(cause, depth + 1, walk);
  }
  if (members === THREW) {
    record.errors = UNREADABLE;
  } else if (members !== undefined) {
    record.members = snapshot.memberCount;
    record.errors = members.map((member) =>
      cleanThrown(member, depth + 1, walk)
    );
  }
  if (isHttp) {
    const fields = httpFields(snapshot);
    const { errorCode: _, ...request } = fields;
    Object.assign(record, request);
    walk.http.set(record, fields);
  }
  if (isError) {
    walk.errors.add(record);
  }
  walk.snapshots.set(record, snapshot);
  return record;
}

function toException(record: Record<string, unknown>, walk: Walk): Error {
  const revive = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(revive)
      : v && typeof v === 'object' && walk.errors.has(v)
        ? toException(v as Record<string, unknown>, walk)
        : v;
  const error = new Error(String(record.message));
  delete error.stack;
  for (const [key, value] of Object.entries(record)) {
    Object.defineProperty(error, key, {
      value: key === 'cause' || key === 'errors' ? revive(value) : value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return error;
}

interface HttpSummary extends HttpFields {
  name: string;
  message: string;
}

interface Entry {
  message: string;
  data: unknown[];
  crumbs: unknown[];
}

const forSentry = <T extends Record<string, unknown>>({
  requestId: _,
  ...rest
}: T): Omit<T, 'requestId'> => rest;

interface ErrorEntry extends Entry {
  exception?: Error;
  details?: unknown;
  context: Record<string, string | number>;
  tags: Record<string, string>;
  http?: HttpSummary;
  registeredRoute: boolean;
  expected: boolean;
}

function contextEntry(message: unknown, context: unknown): Entry {
  const clean = cleanContext(context);
  const crumb = forSentry(clean);
  return {
    message: listedMessage(message),
    data: Object.keys(clean).length ? [clean] : [],
    crumbs: Object.keys(crumb).length ? [crumb] : [],
  };
}

function flatRecord(thrown: Thrown | undefined): unknown {
  if (!thrown || typeof thrown !== 'object' || Array.isArray(thrown)) {
    return thrown;
  }
  const flat: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(thrown)) {
    if (key === 'errors') {
      flat.sampled = Array.isArray(value)
        ? value.filter((member) => member !== TRUNCATED).length
        : value;
    } else if (
      key !== 'stack' &&
      (value === null || typeof value !== 'object')
    ) {
      flat[key === 'code' ? 'errorCode' : key] = value;
    }
  }
  let cause = thrown.cause;
  let picked: Record<string, unknown> | undefined;
  for (let hops = 0; hops <= MAX_DEPTH; hops++) {
    if (!cause || typeof cause !== 'object' || Array.isArray(cause)) {
      break;
    }
    const record = cause as Record<string, unknown>;
    picked ??= record;
    if (typeof record.status === 'number') {
      picked = record;
      break;
    }
    cause = record.cause;
  }
  if (picked) {
    for (const [key, field] of [
      ['causeName', 'name'],
      ['causeStatus', 'status'],
      ['causeErrorCode', 'code'],
    ]) {
      if (picked[field] !== undefined) {
        flat[key] = picked[field];
      }
    }
  }
  return flat;
}

function errorEntry(
  message: unknown,
  error: unknown,
  options: unknown
): ErrorEntry {
  const read = (key: keyof LogOptions) =>
    safeRead(() => (options as LogOptions)[key], undefined);
  const safeMessage = listedMessage(message);
  const walk: Walk = {
    records: 0,
    active: new WeakSet(),
    errors: new WeakSet(),
    http: new WeakMap(),
    snapshots: new WeakMap(),
    sources: new WeakMap(),
  };
  const cleaned = error === undefined ? undefined : cleanThrown(error, 0, walk);
  const record =
    cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)
      ? cleaned
      : undefined;
  const context = cleanContext(read('context'));
  const exception =
    record && walk.errors.has(record)
      ? toException(
          record.message === OMITTED
            ? { ...record, message: safeMessage }
            : record,
          walk
        )
      : undefined;
  const fields = record && walk.http.get(record);
  const expected = read('expected');
  const snapshot = record && walk.snapshots.get(record);
  return {
    registeredRoute: !!snapshot && isRegisteredUrl(snapshot.url),
    expected:
      expected === 'auto'
        ? !!snapshot && safeRead(() => classifySnapshot(snapshot), false)
        : expected === true,
    message: safeMessage,
    data: [
      ...(cleaned === undefined ? [] : [cleaned]),
      ...(Object.keys(context).length ? [context] : []),
    ],
    crumbs: [
      ...(cleaned === undefined ? [] : [flatRecord(cleaned)]),
      ...(Object.keys(forSentry(context)).length ? [forSentry(context)] : []),
    ],
    exception,
    details: flatRecord(cleaned),
    context,
    tags: cleanTags(read('tags')),
    http:
      record && fields
        ? {
            name: String(record.name),
            message: typeof record.message === 'string' ? record.message : '',
            ...fields,
          }
        : undefined,
  };
}

// ---------------------------------------------------------------------------
// Expected-failure classification
// ---------------------------------------------------------------------------

/**
 * True for failures that are normal operation rather than bugs: 401 session
 * expiry, 429 rate limit, aborted/cancelled requests and network/offline
 * errors. Pass `statuses` for call-site specific ones (e.g. 403 guest quota).
 */
export function isExpectedFailure(
  error: unknown,
  options: { statuses?: number[] } = {}
): boolean {
  return safeRead(
    () =>
      !!error &&
      typeof error === 'object' &&
      classifySnapshot(readSnapshot(error), options.statuses),
    false
  );
}

const OFFLINE_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT']);
const FETCH_FAILURE =
  /^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.|Network Error)$/;

const isFetchFailureMessage = (message: unknown) =>
  isShort(message) && FETCH_FAILURE.test(message);

function classifySnapshot(
  { name, code, status, message }: Readonly<Snapshot>,
  statuses?: number[]
): boolean {
  if (name === 'AbortError' || name === 'CanceledError') {
    return true;
  }
  if (code === 'ERR_CANCELED' || code === 'ERR_NETWORK') {
    return true;
  }
  if (
    status !== undefined &&
    (status === 401 || status === 429 || !!statuses?.includes(status))
  ) {
    return true;
  }
  if (!(typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return false;
  }
  return (
    (isShort(code) && OFFLINE_CODES.has(code)) ||
    (name === 'TypeError' && isFetchFailureMessage(message))
  );
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const COLOURS: Record<LogLevel, { css: string; ansi: string }> = {
  debug: { css: 'color:#888', ansi: '\u001b[90m' },
  info: { css: 'color:#2b7de9', ansi: '\u001b[94m' },
  warn: { css: 'color:#d98e00', ansi: '\u001b[93m' },
  error: { css: 'color:#e03131', ansi: '\u001b[91m' },
};
const ANSI_RESET = '\u001b[0m';

const consoleCalls: { level: LogLevel; args: unknown[] }[] = [];

/**
 * True when `args` and `level` match a console write the logger has
 * in flight. Sentry's console integration would turn that write into a second
 * breadcrumb duplicating the logger's own; instrumentation-client.ts drops
 * those via `beforeBreadcrumb`.
 */
export function isLoggerConsoleCall(args: unknown, level: unknown): boolean {
  return (
    Array.isArray(args) &&
    consoleCalls.some(
      (call) =>
        call.level === level &&
        call.args.length === args.length &&
        call.args.every((arg, i) => Object.is(arg, args[i]))
    )
  );
}

function consoleArgs(
  env: string,
  level: LogLevel,
  label: string,
  entry: Entry
): unknown[] {
  if (env === 'production') {
    return [`${label} ${entry.message}`, ...entry.data];
  }
  const time = new Date().toISOString().slice(11, 23);
  if (typeof window !== 'undefined') {
    return [
      `%c${time} ${label}%c ${entry.message}`,
      COLOURS[level].css,
      '',
      ...entry.data,
    ];
  }
  return [
    `${COLOURS[level].ansi}${time} ${label}${ANSI_RESET} ${entry.message}`,
    ...entry.data,
  ];
}

function writeConsole(level: LogLevel, entry: Entry): void {
  const env = currentEnvironment();
  if (env === 'test') {
    return;
  }
  if (env === 'production' && (level === 'debug' || level === 'info')) {
    return;
  }
  const label = `[${level.toUpperCase()}]`;
  const args = consoleArgs(env, level, label, entry);
  const call = { level, args };
  consoleCalls.push(call);
  try {
    console[level](...args);
  } finally {
    consoleCalls.splice(consoleCalls.lastIndexOf(call), 1);
  }
}

function sentryClientAvailable(): boolean {
  return safeRead(() => !!Sentry.getClient?.(), false);
}

function sendBreadcrumb(level: 'warning' | 'error', entry: Entry): void {
  if (!sentryClientAvailable()) {
    return;
  }
  Sentry.addBreadcrumb({
    category: 'log',
    level,
    message: entry.message,
    ...(entry.crumbs.length ? { data: { details: entry.crumbs } } : {}),
  });
}

function report(entry: ErrorEntry): void {
  if (!sentryClientAvailable()) {
    return;
  }
  const { http } = entry;
  const tags: Record<string, string> = {
    ...forSentry(entry.tags),
    ...(http?.status === undefined
      ? {}
      : { 'http.status': String(http.status) }),
    ...(http?.method ? { 'http.method': http.method } : {}),
    ...(http?.path ? { 'http.path': http.path } : {}),
  };
  const extra: Record<string, unknown> = {
    ...forSentry(entry.context),
    logMessage: entry.message,
    ...(entry.details === undefined ? {} : { details: entry.details }),
  };
  // Without a fingerprint every endpoint's 500 would merge into one issue.
  const grouping = http
    ? {
        contexts: { http_error: { ...http } },
        fingerprint: [
          'http',
          http.method ?? '',
          http.path ?? '',
          String(http.status ?? ''),
          http.errorCode ?? '',
        ],
      }
    : {};
  if (entry.exception) {
    Sentry.captureException(entry.exception, { tags, extra, ...grouping });
  } else {
    Sentry.captureMessage(entry.message, {
      level: 'error',
      tags,
      extra,
      ...grouping,
    });
  }
}

// Expected failures are warn-only, which would hide a real outage (every call
// failing with ERR_NETWORK / CORS) or a misrouted bearer (401 on a normal
// endpoint). Send one warning-level event per endpoint per minute for those.
const OUTAGE_EVENT_INTERVAL_MS = 60_000;
const monotonicNow = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
// Auth *actions* (a 401 here is a normal wrong-credentials / expired-refresh
// outcome). Other /auth/* endpoints (auth/kids, auth/linked-accounts, ...) are
// ordinary authenticated calls: a 401 there is worth one event per minute.
const AUTH_PATH =
  /^\/(?:api\/v1\/)?auth\/(?:login|logout|register|refresh|refresh-token|apple|google|send-verification|verify-email|request-password-reset|reset-password|validate-reset-token|change-password)(?:\/|$)/;
const MAX_OUTAGE_KEYS = 200;
const lastOutageEvent = new Map<string, { at: number; reports: number }>();

function maybeReportExpectedOutage(entry: ErrorEntry): void {
  const { http } = entry;
  if (!(http && sentryClientAvailable())) {
    return;
  }
  const network = http.errorCode === 'ERR_NETWORK';
  const unauthorised =
    http.status === 401 &&
    entry.registeredRoute &&
    !AUTH_PATH.test(http.path ?? '');
  if (!(network || unauthorised)) {
    return;
  }
  if (
    network &&
    typeof navigator !== 'undefined' &&
    navigator.onLine === false
  ) {
    return;
  }
  const key = `${http.method ?? ''} ${http.path ?? ''} ${network ? 'net' : '401'}`;
  const now = monotonicNow();
  const last = lastOutageEvent.get(key);
  const cooling = (entry: { at: number }) =>
    now >= entry.at && now - entry.at < OUTAGE_EVENT_INTERVAL_MS;
  const expired: string[] = [];
  if (last === undefined && lastOutageEvent.size >= MAX_OUTAGE_KEYS) {
    for (const [candidate, entry] of lastOutageEvent) {
      if (!cooling(entry)) {
        expired.push(candidate);
      }
    }
    if (lastOutageEvent.size - expired.length >= MAX_OUTAGE_KEYS) {
      return;
    }
  }
  if (last !== undefined && cooling(last)) {
    return;
  }
  const reports = (last?.reports ?? 0) + 1;
  const summary =
    `Expected failure: ${network ? 'network error' : 'unauthorised'} ${http.method ?? ''} ${http.path ?? ''}`.trim();
  // Sentry's default Dedupe drops an event identical to the previous one, so a repeat carries its report number.
  Sentry.captureMessage(
    reports === 1 ? summary : `${summary} (report ${reports})`,
    {
      level: 'warning',
      tags: {
        ...(http.method ? { 'http.method': http.method } : {}),
        ...(http.path ? { 'http.path': http.path } : {}),
        'http.status': String(http.status ?? ''),
        expected: 'true',
      },
      fingerprint: [
        'expected-failure',
        network ? 'network' : '401',
        http.method ?? '',
        http.path ?? '',
      ],
      extra: { logMessage: entry.message },
    }
  );
  for (const candidate of expired) {
    lastOutageEvent.delete(candidate);
  }
  lastOutageEvent.delete(key);
  lastOutageEvent.set(key, { at: now, reports });
}

export interface Logger {
  debug: (message: LogMessage, context?: LogContext) => void;
  info: (message: LogMessage, context?: LogContext) => void;
  warn: (message: LogMessage, context?: LogContext) => void;
  /**
   * `error` is the thrown value. With `{ expected: true }` this logs at warn
   * level and does not create a Sentry issue (except a rate-limited warning
   * event for network errors / 401 on non-auth endpoints). Never throws.
   */
  error: (message: LogMessage, error?: unknown, options?: LogOptions) => void;
}

const safely = (fn: () => void) => {
  try {
    fn();
  } catch {
    // Logging must never throw.
  }
};

const devOnly =
  (level: 'debug' | 'info') => (message: LogMessage, context?: LogContext) =>
    safely(() => {
      if (currentEnvironment() === 'development') {
        writeConsole(level, contextEntry(message, context));
      }
    });

function emitWarn(entry: Entry): void {
  safely(() => writeConsole('warn', entry));
  safely(() => sendBreadcrumb('warning', entry));
}

export const logger: Logger = {
  debug: devOnly('debug'),
  info: devOnly('info'),
  warn: (message, context) =>
    safely(() => emitWarn(contextEntry(message, context))),
  error: (message, error, options = {}) =>
    safely(() => {
      const entry = errorEntry(message, error, options);
      if (entry.expected) {
        emitWarn(entry);
        safely(() => maybeReportExpectedOutage(entry));
        return;
      }
      safely(() => writeConsole('error', entry));
      safely(() =>
        sendBreadcrumb('error', {
          message: entry.message,
          data: [],
          crumbs: [],
        })
      );
      safely(() => report(entry));
    }),
};

export default logger;
