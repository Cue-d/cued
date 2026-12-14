import { SlackHelperError } from "../helper/client.js";
import type { SlackConversationsResult, SlackTransport } from "../transport.js";

const FAMILIES = ["direct", "channels"] as const;
export type SlackConversationFamily = (typeof FAMILIES)[number];
const TYPES = {
  direct: "im,mpim",
  channels: "public_channel,private_channel",
};

export function nextConversationFamily(family: SlackConversationFamily) {
  return family === "direct" ? "channels" : undefined;
}

// Guard filtered responses separately from the number of known channels.
const MAX_EMPTY_PAGES = 25;
type Progress = {
  cursor: string;
  anchor: string;
  pages: number;
  empty: number;
  restarted?: boolean;
};
export type SlackDiscovery = Partial<Record<SlackConversationFamily, Progress>>;

export function parseSlackDiscovery(value: unknown): SlackDiscovery | undefined {
  if (!value || typeof value !== "object") return undefined;
  const progress: SlackDiscovery = {};
  for (const family of FAMILIES) {
    const state = (value as Record<string, unknown>)[family];
    if (
      !state ||
      typeof state !== "object" ||
      !("cursor" in state) ||
      typeof state.cursor !== "string"
    )
      continue;
    progress[family] = {
      cursor: state.cursor,
      restarted: "restarted" in state && state.restarted === true,
      anchor: "anchor" in state && typeof state.anchor === "string" ? state.anchor : state.cursor,
      pages: "pages" in state && typeof state.pages === "number" ? state.pages : 1,
      empty: "empty" in state && typeof state.empty === "number" ? state.empty : 0,
    };
  }
  return progress.direct || progress.channels ? progress : undefined;
}

type DiscoveryPage = {
  family: SlackConversationFamily;
  cursor?: string;
  page: SlackConversationsResult;
  prior?: Progress;
};

/** One page per unfinished family. Hold the original time window across all workers. */
export async function discoverConversations(
  client: SlackTransport,
  limit: number,
  scan: {
    mode: "full" | "incremental";
    conversationFamily?: SlackConversationFamily;
    conversationCursor?: string | null;
    discovery?: SlackDiscovery;
  },
): Promise<DiscoveryPage[]> {
  const previous = scan.discovery;
  const families =
    scan.mode === "full"
      ? [scan.conversationFamily ?? "direct"]
      : FAMILIES.filter((family) => !previous || previous[family]);
  return Promise.all(
    families.map(async (family) => {
      const prior = previous?.[family];
      const cursor = scan.mode === "full" ? (scan.conversationCursor ?? undefined) : prior?.cursor;
      try {
        const page = await client.listConversations(TYPES[family], cursor, limit);
        return { family, cursor, page, prior };
      } catch (error) {
        // Expired discovery cursors may be issued again after restarting from page one.
        // Forget the old cycle detector and permit one replay per family per scan.
        if (
          !cursor ||
          prior?.restarted ||
          !(error instanceof SlackHelperError) ||
          error.slackCode !== "invalid_cursor"
        )
          throw error;
        const page = await client.listConversations(TYPES[family], undefined, limit);
        return {
          family,
          page,
          prior: { cursor: "", anchor: "", pages: 0, empty: 0, restarted: true },
        };
      }
    }),
  );
}

/** Advance only once all conversations on the current page are finished. */
export function advanceDiscovery({ page, cursor, prior }: DiscoveryPage): Progress | undefined {
  const next = page.nextCursor;
  if (!next) return undefined;
  const empty = page.conversations.length ? 0 : (prior?.empty ?? 0) + 1;
  if (next === cursor || next === prior?.anchor || empty > MAX_EMPTY_PAGES) {
    throw new Error("Slack conversation discovery stopped making progress");
  }
  // Brent's cycle detection compares with a cursor saved at powers of two.
  // This bounds checkpoint size even for large workspaces and catches long cycles.
  const pages = (prior?.pages ?? 0) + 1;
  const anchor = prior && (pages & (pages - 1)) !== 0 ? prior.anchor : next;
  return { cursor: next, anchor, pages, empty, restarted: prior?.restarted };
}
