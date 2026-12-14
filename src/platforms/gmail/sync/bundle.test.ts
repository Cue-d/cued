import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GmailMessage } from "../api/client.js";
import { buildGmailSyncBundle } from "./bundle.js";
import { buildGmailRawEvents } from "./events.js";

const gmailClientMock = vi.hoisted(() => ({
  getProfile: vi.fn(),
  listHistory: vi.fn(),
  listMessages: vi.fn(),
  getMessage: vi.fn(),
}));

vi.mock("../api/client.js", () => ({
  GmailClient: {
    fromKeychain: vi.fn(() => gmailClientMock),
  },
  isGmailNotFoundError: (error: unknown) =>
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: unknown }).status === 404,
}));

function gmailMessage(input: {
  id: string;
  threadId: string;
  from: string;
  to?: string;
  cc?: string;
  subject?: string;
  internalDate?: string;
  payload?: GmailMessage["payload"];
}): GmailMessage {
  return {
    id: input.id,
    threadId: input.threadId,
    internalDate: input.internalDate ?? "1700000000000",
    payload: input.payload ?? {
      headers: [
        { name: "From", value: input.from },
        { name: "To", value: input.to ?? "Me <me@example.com>" },
        ...(input.cc ? [{ name: "Cc", value: input.cc }] : []),
        { name: "Subject", value: input.subject ?? "Project" },
      ],
      mimeType: "text/plain",
      body: { data: Buffer.from("hello").toString("base64url") },
    },
  };
}

describe("Gmail sync bundle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gmailClientMock.getProfile.mockResolvedValue({
      emailAddress: "me@example.com",
      historyId: "history-2",
      messagesTotal: 2,
      threadsTotal: 1,
    });
  });

  it("holds the starting history ID until the incremental page chain finishes", async () => {
    const message = { id: "m-new", threadId: "t-1" };
    gmailClientMock.listHistory
      .mockResolvedValueOnce({
        historyId: "history-2",
        history: [{ messagesAdded: [{ message }, { message }] }],
        nextPageToken: "next",
      })
      .mockResolvedValueOnce({ historyId: "history-3" });
    gmailClientMock.getMessage.mockResolvedValue(
      gmailMessage({ ...message, from: "friend@example.com" }),
    );

    const first = await buildGmailSyncBundle({
      pageBudget: 1,
      sourceCursor: {
        phase: "incremental",
        historicalSyncComplete: true,
        historyId: "history-1",
        lastSyncAt: 100,
      },
    });
    expect(first.hasMore).toBe(true);
    expect(first.sourceCursor).toMatchObject({
      historyId: "history-1",
      pageToken: "next",
      lastSyncAt: 100,
    });
    expect(first.proofs?.[0]?.resumeCursor).toEqual(first.sourceCursor);
    expect(first.rawEvents.some((event) => event.entityKind === "message")).toBe(true);
    expect(gmailClientMock.getMessage).toHaveBeenCalledTimes(1);

    const last = await buildGmailSyncBundle({ sourceCursor: first.sourceCursor });
    expect(last.hasMore).toBe(false);
    expect(gmailClientMock.listHistory).toHaveBeenLastCalledWith({
      startHistoryId: "history-1",
      pageToken: "next",
      maxResults: 50,
    });
    expect(last.syncMode).toBe("incremental");
    expect(last.sourceCursor).toMatchObject({
      historyId: "history-3",
      pageToken: null,
      pageCount: 2,
      lastSyncAt: last.proofs?.[0]?.completedAt,
    });
  });

  it("resumes historical mail and skips only messages that disappeared before fetch", async () => {
    gmailClientMock.listMessages
      .mockResolvedValueOnce({
        messages: [{ id: "m-1" }],
        nextPageToken: "next",
      })
      .mockResolvedValueOnce({ messages: [{ id: "vanished" }, { id: "m-2" }] });
    gmailClientMock.getMessage.mockImplementation(async (id: string) => {
      if (id === "vanished") throw { status: 404 };
      return gmailMessage({
        id,
        threadId: "t-1",
        from: "friend@example.com",
        internalDate: id === "m-1" ? "200" : "100",
      });
    });

    const first = await buildGmailSyncBundle({ pageBudget: 1 });
    expect(first.hasMore).toBe(true);
    expect(first.continuation?.reason).toBe("account_pagination");
    expect(first.proofs?.[0]).toMatchObject({
      status: "running",
      resumeCursor: first.sourceCursor,
    });

    const last = await buildGmailSyncBundle({ sourceCursor: first.sourceCursor });
    expect(last.hasMore).toBe(false);
    expect(gmailClientMock.listMessages).toHaveBeenLastCalledWith({
      pageToken: "next",
      maxResults: 50,
    });
    expect(last.rawEvents.filter((event) => event.entityKind === "message")).toMatchObject([
      { externalEventId: "m-2" },
    ]);
    expect(last.sourceCursor).toMatchObject({ phase: "incremental", historicalSyncComplete: true });
    expect(last.proofs?.[0]).toMatchObject({
      status: "complete",
      coverage: { oldestMessageInternalDate: 100, newestMessageInternalDate: 200 },
      stats: { listedMessageCount: 3, fetchedMessageCount: 2, pageCount: 2 },
    });
  });

  it("distinguishes observed drafts and sent mail without assuming unlabeled mail was sent", () => {
    const labels = [["DRAFT"], ["SENT"], ["DRAFT", "SENT"], ["INBOX"], undefined];
    const events = buildGmailRawEvents({
      accountKey: "me@example.com",
      emailAddress: "me@example.com",
      observedAt: 1700000000000,
      messages: labels.map((labelIds, i) => ({
        ...gmailMessage({
          id: String(i),
          threadId: "thread",
          from: "me@example.com",
          to: "friend@example.com",
        }),
        labelIds,
      })),
    });
    const messages = events.filter((e) => e.entityKind === "message").map((e) => e.payload);
    expect(messages).toEqual(
      ["draft", "sent", "draft", null, null].map((status) =>
        expect.objectContaining({ isFromMe: true, status }),
      ),
    );
  });

  it("keeps first event order and the latest display name across threads", () => {
    const second = gmailMessage({ id: "2", threadId: "b", from: "Ali <ALICE@example.com>" });
    const events = buildGmailRawEvents({
      accountKey: "me@example.com",
      emailAddress: "me@example.com",
      observedAt: 1,
      messages: [
        gmailMessage({ id: "1", threadId: "a", from: "Alice <alice@example.com>" }),
        second,
        second,
      ],
    });
    expect(events).toMatchObject([
      { entityKind: "contact", payload: { fields: { display_name: "Ali" } } },
      { externalEntityId: "me@example.com" },
      { externalEventId: "1" },
      { externalEventId: "2" },
      { conversationExternalId: "a" },
      { conversationExternalId: "b" },
    ]);
  });

  it("merges participants across messages in the same Gmail thread", () => {
    const rawEvents = buildGmailRawEvents({
      accountKey: "me@example.com",
      emailAddress: "me@example.com",
      observedAt: 1700000000000,
      messages: [
        gmailMessage({
          id: "m-1",
          threadId: "t-1",
          from: "Alice <alice@example.com>",
          to: "Me <me@example.com>",
        }),
        gmailMessage({
          id: "m-2",
          threadId: "t-1",
          from: "Me <me@example.com>",
          to: "Bob <bob@example.com>",
        }),
      ],
    });

    const conversations = rawEvents.filter((event) => event.entityKind === "conversation");
    expect(conversations).toHaveLength(1);
    expect(conversations[0]?.payload).toEqual(
      expect.objectContaining({
        conversationType: "group",
        participants: expect.arrayContaining([
          { sourceEntityKey: "gmail:alice@example.com", isSelf: false },
          { sourceEntityKey: "gmail:bob@example.com", isSelf: false },
          { sourceEntityKey: "gmail:me@example.com", isSelf: true },
        ]),
      }),
    );
  });

  it("projects Gmail attachment metadata with provider fetch coordinates", () => {
    const rawEvents = buildGmailRawEvents({
      accountKey: "me@example.com",
      emailAddress: "me@example.com",
      observedAt: 1700000000000,
      messages: [
        gmailMessage({
          id: "m-attachment",
          threadId: "t-1",
          from: "Alice <alice@example.com>",
          payload: {
            mimeType: "multipart/mixed",
            headers: [
              { name: "From", value: "Alice <alice@example.com>" },
              { name: "To", value: "Me <me@example.com>" },
              { name: "Subject", value: "Spec" },
            ],
            parts: [
              {
                partId: "0",
                mimeType: "text/plain",
                body: { data: Buffer.from("see attached").toString("base64url") },
              },
              {
                partId: "1",
                mimeType: "application/pdf",
                filename: "spec.pdf",
                body: { attachmentId: "att-1", size: 1234 },
              },
            ],
          },
        }),
      ],
    });

    const message = rawEvents.find((event) => event.entityKind === "message");
    expect(message?.payload).toEqual(
      expect.objectContaining({
        attachments: [
          expect.objectContaining({
            sourceAttachmentKey: "gmail:m-attachment:attachment:att-1",
            filename: "spec.pdf",
            mime_type: "application/pdf",
            access_kind: "provider_fetch",
            access_ref: { messageId: "m-attachment", attachmentId: "att-1" },
            availability_status: "available",
          }),
        ],
      }),
    );
  });
});
