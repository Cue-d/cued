import {
  API_URLS,
  CONTENT_TYPES,
  COOKIE_NAMES,
  DEFAULT_HEADERS,
  DEFAULT_X_LI_TRACK,
  GRAPHQL_QUERY_IDS,
  RETRY_CONFIG,
} from "./constants.js";
import type { Cookie } from "./types.js";

export class LinkedInAuthError extends Error {
  constructor(
    message: string,
    public statusCode: number,
  ) {
    super(message);
    this.name = "LinkedInAuthError";
  }
}

export class LinkedInRequestError extends Error {
  constructor(
    message: string,
    public statusCode: number,
    public response?: string,
  ) {
    super(message);
    this.name = "LinkedInRequestError";
  }
}

function getCSRFToken(cookies: Cookie[]): string | null {
  const sessionCookie = cookies.find((cookie) => cookie.name === COOKIE_NAMES.sessionId);
  return sessionCookie ? sessionCookie.value.replace(/^"|"$/g, "") : null;
}

function formatCookieHeader(cookies: Cookie[]): string {
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

function extractResponseCookies(response: Response): string[] {
  const getSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie?.bind(response.headers);
  if (typeof getSetCookie === "function") {
    return getSetCookie();
  }
  const combined = response.headers.get("set-cookie");
  return combined ? [combined] : [];
}

function isLinkedInAuthUrl(url: string | null): boolean {
  if (!url) {
    return false;
  }
  return /linkedin\.com\/(?:login|checkpoint|authwall)/i.test(url);
}

function invalidatesAuth(response: Response): boolean {
  if (response.redirected && isLinkedInAuthUrl(response.url)) {
    return true;
  }

  const location = response.headers.get("location");
  if (response.status >= 300 && response.status < 400 && isLinkedInAuthUrl(location)) {
    return true;
  }

  return extractResponseCookies(response).some((cookie) =>
    /\bli_at\s*=\s*(?:delete me)?\s*(?:;|$)/i.test(cookie),
  );
}

export type LinkedInRequestOptions = {
  userAgent?: string;
  pageInstance?: string;
  xLiTrack?: string;
  allowRedirects?: boolean;
  signal?: AbortSignal;
  maxRetries?: number;
};

class AuthedRequest {
  private readonly headers: Record<string, string> = { ...DEFAULT_HEADERS };

  constructor(
    private readonly url: string,
    cookies: Cookie[],
    private readonly options: LinkedInRequestOptions = {},
  ) {
    if (this.options.userAgent) {
      this.headers["User-Agent"] = this.options.userAgent;
    }
    this.headers.Cookie = formatCookieHeader(cookies);
    const csrfToken = getCSRFToken(cookies);
    if (csrfToken) {
      this.headers["csrf-token"] = csrfToken;
    }
  }

  withHeader(key: string, value: string): this {
    this.headers[key] = value;
    return this;
  }

  withXLIHeaders(): this {
    this.headers["x-li-track"] = this.options.xLiTrack ?? DEFAULT_X_LI_TRACK;
    this.headers["x-li-page-instance"] =
      this.options.pageInstance ?? DEFAULT_HEADERS["x-li-page-instance"];
    return this;
  }

  async doRaw(): Promise<Response> {
    const maxRetries = this.options.maxRetries ?? RETRY_CONFIG.maxRetries;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const response = await fetch(this.url, {
        method: "GET",
        headers: this.headers,
        redirect: this.options.allowRedirects === false ? "manual" : "follow",
        signal: this.options.signal,
      });

      if (
        (RETRY_CONFIG.authErrorStatusCodes as readonly number[]).includes(response.status) ||
        invalidatesAuth(response)
      ) {
        throw new LinkedInAuthError(
          `Authentication failed: ${response.status} ${response.statusText}`,
          response.status,
        );
      }

      if ((RETRY_CONFIG.retryableStatusCodes as readonly number[]).includes(response.status)) {
        if (attempt < maxRetries) {
          await sleep(withJitter(RETRY_CONFIG.baseDelayMs * 2 ** attempt));
          continue;
        }
        throw new LinkedInRequestError(
          `Request failed after retries: ${response.status} ${response.statusText}`,
          response.status,
        );
      }

      if (!response.ok) {
        throw new LinkedInRequestError(
          `Request failed: ${response.status} ${response.statusText}`,
          response.status,
          await response.text(),
        );
      }

      return response;
    }

    throw new LinkedInRequestError("Request failed unexpectedly", 500);
  }

  async doJSON<T>(): Promise<T> {
    const response = await this.doRaw();
    return (await response.json()) as T;
  }
}

export function linkedInEncode(value: string): string {
  return encodeURIComponent(value).replace(/[()]/g, (character) =>
    character === "(" ? "%28" : "%29",
  );
}

function queriesToString(variables: Record<string, string>): string {
  return `(${Object.entries(variables)
    .map(([key, value]) => `${key}:${value}`)
    .join(",")})`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withJitter(ms: number): number {
  return Math.max(50, Math.round(ms * (0.85 + Math.random() * 0.3)));
}

export function newGetRequest(
  url: string,
  cookies: Cookie[],
  options?: LinkedInRequestOptions,
): AuthedRequest {
  return new AuthedRequest(url, cookies, options);
}

export function newMessagingGraphQLRequest(
  cookies: Cookie[],
  queryId: keyof typeof GRAPHQL_QUERY_IDS,
  variables: Record<string, string>,
  options?: LinkedInRequestOptions,
): AuthedRequest {
  const query = `queryId=${GRAPHQL_QUERY_IDS[queryId]}&variables=${queriesToString(variables)}`;
  return newGetRequest(`${API_URLS.messagingGraphQL}?${query}`, cookies, options)
    .withHeader("Accept", CONTENT_TYPES.graphql)
    .withHeader("Referer", `${API_URLS.messagingBase}/`)
    .withXLIHeaders();
}
