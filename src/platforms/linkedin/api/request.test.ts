import { afterEach, describe, expect, it, vi } from "vitest";
import { API_URLS, GRAPHQL_QUERY_IDS } from "./constants.js";
import {
  LinkedInAuthError,
  linkedInEncode,
  newGetRequest,
  newMessagingGraphQLRequest,
} from "./request.js";

const cookies = [
  {
    name: "li_at",
    value: "token",
    domain: ".linkedin.com",
    path: "/",
  },
  {
    name: "JSESSIONID",
    value: '"ajax:123"',
    domain: ".linkedin.com",
    path: "/",
  },
];

describe("linkedin request auth invalidation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("treats cleared li_at cookies as auth invalidation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 200,
            headers: {
              "set-cookie":
                "li_at=; Path=/; Domain=.linkedin.com; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
            },
          }),
      ),
    );

    await expect(
      newGetRequest("https://www.linkedin.com/voyager/api/test", cookies).doRaw(),
    ).rejects.toBeInstanceOf(LinkedInAuthError);
  });

  it("treats delete me li_at cookies as auth invalidation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 200,
            headers: {
              "set-cookie": "li_at=delete me; Path=/; Domain=.linkedin.com",
            },
          }),
      ),
    );

    await expect(
      newGetRequest("https://www.linkedin.com/voyager/api/test", cookies).doRaw(),
    ).rejects.toBeInstanceOf(LinkedInAuthError);
  });

  it("uses the captured browser user agent for authenticated requests", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await newGetRequest("https://www.linkedin.com/voyager/api/test", cookies, {
      userAgent: "Cued LinkedIn Test/1.0",
    }).doRaw();

    expect(fetchMock).toHaveBeenCalledWith(
      "https://www.linkedin.com/voyager/api/test",
      expect.objectContaining({
        headers: expect.objectContaining({
          "User-Agent": "Cued LinkedIn Test/1.0",
        }),
      }),
    );
  });

  it("keeps encoded messaging variables intact on GET requests", async () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);

    await newMessagingGraphQLRequest(
      cookies,
      "messengerConversations",
      { mailboxUrn: "urn%3Ali%3Atest", count: "20" },
      { xLiTrack: "track", pageInstance: "page" },
    ).doRaw();

    expect(fetchMock).toHaveBeenCalledWith(
      `${API_URLS.messagingGraphQL}?queryId=${GRAPHQL_QUERY_IDS.messengerConversations}&variables=(mailboxUrn:urn%3Ali%3Atest,count:20)`,
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Accept: "application/graphql",
          Referer: `${API_URLS.messagingBase}/`,
          "x-li-track": "track",
          "x-li-page-instance": "page",
          "x-restli-protocol-version": "2.0.0",
        }),
      }),
    );
  });

  it("encodes tuple-style linkedin urn parentheses", () => {
    expect(linkedInEncode("urn:li:msg_conversation:(urn:li:fsd_profile:SELF123,CONV123)")).toBe(
      "urn%3Ali%3Amsg_conversation%3A%28urn%3Ali%3Afsd_profile%3ASELF123%2CCONV123%29",
    );
  });
});
