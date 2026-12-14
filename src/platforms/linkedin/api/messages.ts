import type { LinkedInClient, MessagesResult } from "./client.js";
import { PAGINATION_DEFAULTS } from "./constants.js";
import { linkedInEncode, newMessagingGraphQLRequest } from "./request.js";
import type { AttributedText, Message, PagingMetadata } from "./types.js";

interface MessagePage {
  elements: RawMessage[];
  paging?: PagingMetadata & { prevCursor?: string | null };
}

interface MessagesGraphQLResponse {
  errors?: unknown[];
  data?: {
    messengerMessagesByConversation?: MessagePage;
    messengerMessagesBySyncToken?: MessagePage;
    messengerMessagesByAnchorTimestamp?: MessagePage;
  };
}

interface RawMessage {
  entityUrn?: string;
  body?: {
    text?: string;
    attributes?: Array<{ start: number; length: number; type: string; [key: string]: unknown }>;
  };
  deliveredAt?: number;
  sender?: {
    entityUrn?: string;
    participantType?: {
      member?: {
        profileUrl?: string;
        firstName?: string;
        lastName?: string;
        headline?: string;
        picture?: { url?: string; width?: number; height?: number };
      };
      organization?: {
        name?: string;
        logoUrl?: string;
        pageUrl?: string;
      };
    };
  };
  messageBodyRenderFormat?: Message["messageBodyRenderFormat"];
  renderContent?: Array<Record<string, unknown>>;
  reactionSummaries?: Array<{ emoji: string; count: number; viewerReacted: boolean }>;
  conversationUrn?: string;
  backendUrn?: string;
  "*conversation"?: string;
}

function ensureMsgConversationURN(conversationId: string): string {
  if (conversationId.startsWith("urn:li:msg_conversation:")) {
    return conversationId;
  }
  if (conversationId.startsWith("urn:li:fsd_conversation:")) {
    return `urn:li:msg_conversation:${conversationId.replace("urn:li:fsd_conversation:", "")}`;
  }
  return `urn:li:msg_conversation:${conversationId}`;
}

function parseRawMessage(raw: RawMessage, conversationURN: string): Message {
  const body: AttributedText = {
    text: raw.body?.text ?? "",
    attributes: raw.body?.attributes?.map((attribute) => ({ ...attribute })),
  };

  const member = raw.sender?.participantType?.member;
  const organization = raw.sender?.participantType?.organization;
  const picture = member?.picture?.url
    ? {
        url: member.picture.url,
        width: member.picture.width,
        height: member.picture.height,
      }
    : undefined;

  return {
    entityURN: raw.entityUrn ?? raw.backendUrn ?? "",
    body,
    deliveredAt: raw.deliveredAt ?? 0,
    sender: {
      entityURN: raw.sender?.entityUrn ?? "",
      participantType: {
        member: member
          ? {
              profileUrl: member.profileUrl ?? "",
              firstName: member.firstName ?? "",
              lastName: member.lastName ?? "",
              headline: member.headline,
              picture,
            }
          : undefined,
        organization: organization
          ? {
              name: organization.name ?? "",
              logoUrl: organization.logoUrl,
              pageUrl: organization.pageUrl,
            }
          : undefined,
      },
    },
    messageBodyRenderFormat: raw.messageBodyRenderFormat ?? "DEFAULT",
    renderContent: raw.renderContent,
    reactionSummaries: raw.reactionSummaries,
    conversationURN: raw.conversationUrn ?? raw["*conversation"] ?? conversationURN,
  };
}

function parseMessages(response: MessagesGraphQLResponse, conversationURN: string): MessagesResult {
  const page =
    response.data?.messengerMessagesByConversation ??
    response.data?.messengerMessagesBySyncToken ??
    response.data?.messengerMessagesByAnchorTimestamp;
  // A failed or partial GraphQL response is not proof that the thread is exhausted.
  if (response.errors?.length || !Array.isArray(page?.elements)) {
    throw new Error("LinkedIn returned an incomplete message page");
  }
  const { paging } = page;
  return {
    messages: page.elements.map((message) => parseRawMessage(message, conversationURN)),
    metadata: paging
      ? { start: paging.start, count: paging.count, total: paging.total }
      : undefined,
    prevCursor: typeof paging?.prevCursor === "string" ? paging.prevCursor : null,
  };
}

export async function getMessages(
  client: LinkedInClient,
  conversationId: string,
): Promise<MessagesResult> {
  const conversationURN = ensureMsgConversationURN(conversationId);
  const response = await newMessagingGraphQLRequest(
    client.cookies,
    "messengerMessagesByConversation",
    {
      conversationUrn: linkedInEncode(conversationURN),
    },
    client.requestOptions,
  ).doJSON<MessagesGraphQLResponse>();

  return parseMessages(response, conversationURN);
}

export async function getMessagesWithPrevCursor(
  client: LinkedInClient,
  conversationId: string,
  prevCursor: string,
): Promise<MessagesResult> {
  const conversationURN = ensureMsgConversationURN(conversationId);
  const response = await newMessagingGraphQLRequest(
    client.cookies,
    "messengerMessagesByConversation",
    {
      conversationUrn: linkedInEncode(conversationURN),
      count: String(PAGINATION_DEFAULTS.messagesCount),
      prevCursor: linkedInEncode(prevCursor),
    },
    client.requestOptions,
  ).doJSON<MessagesGraphQLResponse>();

  return parseMessages(response, conversationURN);
}

export async function getMessagesBefore(
  client: LinkedInClient,
  conversationId: string,
  timestamp: number,
): Promise<MessagesResult> {
  const conversationURN = ensureMsgConversationURN(conversationId);
  const response = await newMessagingGraphQLRequest(
    client.cookies,
    "messengerMessagesByAnchorTimestamp",
    {
      conversationUrn: linkedInEncode(conversationURN),
      deliveredAt: String(timestamp),
      countBefore: String(PAGINATION_DEFAULTS.messagesCount),
      countAfter: "0",
    },
    client.requestOptions,
  ).doJSON<MessagesGraphQLResponse>();

  return parseMessages(response, conversationURN);
}
