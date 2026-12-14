import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { CuedDatabase } from "../../db/database.js";
import {
  projectPendingRawEvents,
  rebuildProjectedState,
} from "../../runtime/projection/projector.js";
import { loadCallHistoryBatch } from "./call-history.js";
import { IMessageReader } from "./reader.js";
import { buildIMessageSyncBundle, resolveIMessageLoader } from "./sync.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

describe("imessage worker loader resolution", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function createSyntheticChatDb(
    messageCount: number,
    options?: { filteredRowIds?: number[]; attachmentRowIds?: number[] },
  ): string {
    const dir = createTempDir("cued-imessage-db-");
    const dbPath = join(dir, "chat.db");
    const db = new DatabaseSync(dbPath);
    const filteredRowIds = new Set(options?.filteredRowIds ?? []);
    const attachmentRowIds = new Set(options?.attachmentRowIds ?? []);

    db.exec(`
      BEGIN;
      CREATE TABLE handle (
        id TEXT NOT NULL,
        service TEXT NOT NULL
      );
      CREATE TABLE chat (
        chat_identifier TEXT NOT NULL,
        display_name TEXT
      );
      CREATE TABLE chat_handle_join (
        chat_id INTEGER NOT NULL,
        handle_id INTEGER NOT NULL
      );
      CREATE TABLE message (
        guid TEXT NOT NULL,
        handle_id INTEGER,
        text TEXT,
        attributedBody BLOB,
        date INTEGER,
        is_from_me INTEGER NOT NULL DEFAULT 0,
        is_sent INTEGER NOT NULL DEFAULT 1,
        is_delivered INTEGER NOT NULL DEFAULT 1,
        is_read INTEGER NOT NULL DEFAULT 0,
        date_read INTEGER,
        error INTEGER NOT NULL DEFAULT 0,
        cache_has_attachments INTEGER NOT NULL DEFAULT 0,
        item_type INTEGER NOT NULL DEFAULT 0,
        associated_message_type INTEGER NOT NULL DEFAULT 0,
        associated_message_emoji TEXT,
        associated_message_guid TEXT
      );
      CREATE TABLE chat_message_join (
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL
      );
      CREATE TABLE attachment (
        guid TEXT NOT NULL,
        filename TEXT,
        uti TEXT,
        mime_type TEXT,
        transfer_name TEXT,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        is_sticker INTEGER NOT NULL DEFAULT 0,
        hide_attachment INTEGER NOT NULL DEFAULT 0,
        ck_record_id TEXT
      );
      CREATE TABLE message_attachment_join (
        message_id INTEGER NOT NULL,
        attachment_id INTEGER NOT NULL
      );
    `);

    db.prepare("INSERT INTO handle (id, service) VALUES (?, ?)").run("+14155550123", "iMessage");
    db.prepare("INSERT INTO chat (chat_identifier, display_name) VALUES (?, ?)").run(
      "chat-1",
      null,
    );
    db.prepare("INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)").run(1, 1);

    const insertMessage = db.prepare(`
      INSERT INTO message (
        guid,
        handle_id,
        text,
        attributedBody,
        date,
        is_from_me,
        is_sent,
        is_delivered,
        is_read,
        date_read,
        error,
        cache_has_attachments,
        item_type,
        associated_message_type,
        associated_message_emoji,
        associated_message_guid
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertChatJoin = db.prepare(
      "INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)",
    );
    const insertAttachment = db.prepare(`
      INSERT INTO attachment (
        guid,
        filename,
        uti,
        mime_type,
        transfer_name,
        total_bytes,
        is_sticker,
        hide_attachment,
        ck_record_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertAttachmentJoin = db.prepare(
      "INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)",
    );

    for (let index = 1; index <= messageCount; index += 1) {
      insertMessage.run(
        `message-${index}`,
        1,
        filteredRowIds.has(index) ? null : `hello ${index}`,
        null,
        index * 1_000_000_000,
        0,
        1,
        1,
        0,
        null,
        0,
        0,
        0,
        filteredRowIds.has(index) ? 2001 : 0,
        null,
        null,
      );
      insertChatJoin.run(1, index);
      if (attachmentRowIds.has(index)) {
        insertAttachment.run(
          `attachment-${index}`,
          `~/Library/Messages/Attachments/${index}/file-${index}.pdf`,
          "com.adobe.pdf",
          "application/pdf",
          `file-${index}.pdf`,
          2_048,
          0,
          0,
          `record-${index}`,
        );
        insertAttachmentJoin.run(index, index);
      }
    }

    db.exec("COMMIT");
    db.close();
    return dbPath;
  }

  function createSyntheticCallHistoryDb(
    calls: Array<{
      pk: number;
      uniqueId: string;
      dateValue: number;
      durationSeconds: number;
      address: string | null;
      name?: string | null;
      serviceProvider?: string | null;
      callType?: number | null;
      originated?: number | null;
      answered?: number | null;
      disconnectedCause?: number | null;
    }> = [],
  ): string {
    const dir = createTempDir("cued-callhistory-db-");
    const dbPath = join(dir, "CallHistory.storedata");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE ZCALLRECORD (
        Z_PK INTEGER PRIMARY KEY,
        ZUNIQUE_ID TEXT,
        ZDATE REAL,
        ZDURATION REAL,
        ZADDRESS TEXT,
        ZNAME TEXT,
        ZSERVICE_PROVIDER TEXT,
        ZCALLTYPE INTEGER,
        ZORIGINATED INTEGER,
        ZANSWERED INTEGER,
        ZDISCONNECTED_CAUSE INTEGER,
        ZHANDLE_TYPE INTEGER,
        ZCALL_CATEGORY INTEGER
      );
    `);

    const insertCall = db.prepare(`
      INSERT INTO ZCALLRECORD (
        Z_PK,
        ZUNIQUE_ID,
        ZDATE,
        ZDURATION,
        ZADDRESS,
        ZNAME,
        ZSERVICE_PROVIDER,
        ZCALLTYPE,
        ZORIGINATED,
        ZANSWERED,
        ZDISCONNECTED_CAUSE,
        ZHANDLE_TYPE,
        ZCALL_CATEGORY
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const call of calls) {
      insertCall.run(
        call.pk,
        call.uniqueId,
        call.dateValue,
        call.durationSeconds,
        call.address,
        call.name ?? null,
        call.serviceProvider ?? "com.apple.Telephony",
        call.callType ?? 1,
        call.originated ?? 0,
        call.answered ?? 0,
        call.disconnectedCause ?? null,
        2,
        1,
      );
    }

    db.close();
    return dbPath;
  }

  it("prefers explicit native binary overrides", () => {
    expect(
      resolveIMessageLoader(
        {
          CUED_IMESSAGE_NATIVE_BINARY: "/tmp/CuedNative",
          CUED_IMESSAGE_DB_PATH: "/tmp/chat.db",
        },
        "/tmp/repo",
      ),
    ).toEqual({
      kind: "native",
      path: "/tmp/CuedNative",
    });
  });

  it("falls back to the TypeScript reader path without a native binary", () => {
    expect(
      resolveIMessageLoader(
        {
          CUED_IMESSAGE_DB_PATH: "/tmp/chat.db",
        },
        "/tmp/repo",
      ),
    ).toEqual({
      kind: "ts",
      path: "/tmp/chat.db",
    });
  });

  it("records one observation time for the batch and preserves the reaction’s own date", () => {
    const path = createSyntheticChatDb(2, { filteredRowIds: [2] });
    const source = new DatabaseSync(path);
    source.exec("UPDATE message SET associated_message_guid = 'message-1' WHERE ROWID = 2");
    source.close();

    const callHistoryPath = createSyntheticCallHistoryDb();
    const startedAt = Date.now();
    const { rawEvents } = buildIMessageSyncBundle({
      path,
      callHistoryPath,
      repoRoot: createTempDir("cued-observed-"),
      env: {},
    });
    const observed = rawEvents.map((event) => event.observedAt);
    expect(new Set(observed).size).toBe(1);
    expect(observed[0]).toBeGreaterThanOrEqual(startedAt);
    expect(observed[0]).toBeLessThanOrEqual(Date.now());
    const reaction = rawEvents.find((event) => event.entityKind === "reaction");
    const occurredAt = Date.UTC(2001, 0, 1, 0, 0, 2);
    expect(reaction).toMatchObject({ occurredAt, payload: { timestamp: occurredAt } });
  });

  it("reconciles edits and unsends behind the cursor, including delayed old timestamps", () => {
    const path = createSyntheticChatDb(4, { attachmentRowIds: [1], filteredRowIds: [4] });
    const callHistoryPath = createSyntheticCallHistoryDb();
    const repoRoot = createTempDir("cued-mutations-");
    const local = new CuedDatabase(join(repoRoot, "local.db"));
    local.migrate();
    const source = new DatabaseSync(path);
    source.exec(
      "ALTER TABLE message ADD COLUMN date_edited INTEGER; ALTER TABLE message ADD COLUMN date_retracted INTEGER",
    );
    source.exec("UPDATE message SET associated_message_guid = 'message-1' WHERE ROWID = 4");
    const build = (sourceCursor?: unknown) =>
      buildIMessageSyncBundle({
        path,
        callHistoryPath,
        repoRoot,
        env: {},
        sourceCursor,
        limit: 10,
      });
    const ingest = (bundle: ReturnType<typeof build>) => {
      local.insertRawEvents(bundle.rawEvents);
      projectPendingRawEvents(local);
    };
    try {
      const initial = build();
      ingest(initial);
      expect(
        local.orm().get(sql`SELECT COUNT(*) AS n FROM message_reactions WHERE is_active = 1`),
      ).toEqual({ n: 1 });
      source
        .prepare("UPDATE message SET text = ?, date_edited = ? WHERE ROWID = 2")
        .run("corrected", 9000000001n);
      const edited = build(initial.sourceCursor);
      ingest(edited);
      expect(edited.sourceCursor).toMatchObject({ rowId: 4, callPk: 0, mutationRowId: 0 });
      expect(edited.rawEvents.find((e) => e.entityKind === "message")?.payload).toMatchObject({
        content: "corrected",
        isEdited: true,
        editedAt: 978307209000,
      });
      expect(
        local
          .orm()
          .get(
            sql`SELECT content, is_edited FROM messages WHERE platform_message_id = 'message-2'`,
          ),
      ).toEqual({ content: "corrected", is_edited: 1 });

      // This edit arrives later with an older timestamp; a timestamp watermark loses it.
      source
        .prepare("UPDATE message SET text = ?, date_edited = ? WHERE ROWID = 3")
        .run("late cloud edit", 5000000000n);
      source.prepare("UPDATE message SET date_retracted = ? WHERE ROWID = 1").run(7000000000n);
      const deleted = build(edited.sourceCursor);
      ingest(deleted);
      const expected = [
        { platform_message_id: "message-1", content: "", is_deleted: 1 },
        { platform_message_id: "message-2", content: "corrected", is_deleted: 0 },
        { platform_message_id: "message-3", content: "late cloud edit", is_deleted: 0 },
      ];
      const read = () =>
        local
          .orm()
          .all(
            sql`SELECT platform_message_id, content, is_deleted FROM messages ORDER BY platform_message_id`,
          );
      expect(read()).toEqual(expected);
      expect(local.orm().get(sql`SELECT COUNT(*) AS n FROM message_attachments`)).toEqual({ n: 0 });
      expect(
        local.orm().get(sql`SELECT COUNT(*) AS n FROM message_reactions WHERE is_active = 1`),
      ).toEqual({ n: 0 });
      const repeat = build(deleted.sourceCursor);
      expect(repeat.rawEvents).toEqual([]);
      expect(repeat.sourceCursor).toEqual(deleted.sourceCursor);
      ingest(repeat);
      expect(read()).toEqual(expected);
      rebuildProjectedState(local);
      expect(read()).toEqual(expected);
      expect(
        local.orm().get(sql`SELECT COUNT(*) AS n FROM message_reactions WHERE is_active = 1`),
      ).toEqual({ n: 0 });
    } finally {
      source.close();
      local.close();
    }
  });

  it("re-observes only the chats that received new messages, not those the edit sweep re-reads", () => {
    const path = createSyntheticChatDb(3);
    const callHistoryPath = createSyntheticCallHistoryDb();
    const repoRoot = createTempDir("cued-mutation-chats-");
    const source = new DatabaseSync(path);
    source.exec(
      "ALTER TABLE message ADD COLUMN date_edited INTEGER; ALTER TABLE message ADD COLUMN date_retracted INTEGER",
    );
    const build = (sourceCursor?: unknown) =>
      buildIMessageSyncBundle({
        path,
        callHistoryPath,
        repoRoot,
        env: {},
        sourceCursor,
        limit: 10,
      });
    const conversationKeys = (bundle: ReturnType<typeof build>) =>
      bundle.rawEvents
        .filter((event) => event.entityKind === "conversation")
        .map((event) => (event.payload as { sourceConversationKey: string }).sourceConversationKey);
    try {
      const initial = build();
      expect(conversationKeys(initial)).toEqual(["1"]);
      source.prepare("UPDATE message SET text = 'edited', date_edited = 1 WHERE ROWID = 2").run();

      // The edit is re-read on every sync from now on; its chat is not re-observed for it.
      const edited = build(initial.sourceCursor);
      expect(edited.rawEvents.some((event) => event.entityKind === "message")).toBe(true);
      expect(conversationKeys(edited)).toEqual([]);

      // A message arrives in another chat: only that chat is observed.
      source
        .prepare("INSERT INTO chat (chat_identifier, display_name) VALUES ('chat-2', NULL)")
        .run();
      source.prepare("INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (2, 1)").run();
      source
        .prepare(
          "INSERT INTO message (guid, handle_id, text, date, is_from_me) VALUES ('message-new', 1, 'hello', ?, 0)",
        )
        .run(9000000000n);
      source.prepare("INSERT INTO chat_message_join (chat_id, message_id) VALUES (2, 4)").run();
      const arrived = build(edited.sourceCursor);
      expect(conversationKeys(arrived)).toEqual(["2"]);
      expect(
        arrived.rawEvents.filter((e) => e.entityKind === "message").map((e) => e.externalEntityId),
      ).toEqual(["message-new"]);
      source.exec("UPDATE message SET text = 'corrected again' WHERE ROWID = 2");
      const corrected = build(arrived.sourceCursor);
      expect(corrected.rawEvents.find((e) => e.entityKind === "message")?.payload).toMatchObject({
        content: "corrected again",
      });
    } finally {
      source.close();
    }
  });

  it("pages historical mutations independently and restarts the sweep", () => {
    const path = createSyntheticChatDb(4);
    const db = new DatabaseSync(path);
    db.exec(
      "ALTER TABLE message ADD COLUMN date_edited INTEGER; UPDATE message SET date_edited = 1234567890",
    );
    const reader = new IMessageReader(path);
    try {
      expect(() => reader.buildSyncBatch(4, 0)).toThrow("positive batch limit");
      expect(() => reader.buildSyncBatch(-1, 2)).toThrow("nonnegative integer cursors");
      expect(() => reader.buildSyncBatch(4, 2, -1)).toThrow("nonnegative integer cursors");
      const first = reader.buildSyncBatch(4, 2);
      expect(first.messages.map((m) => m.id)).toEqual([1, 2]);
      expect(first).toMatchObject({
        cursor: 4,
        fetchedCount: 0,
        mutationCursor: 2,
        mutationHasMore: true,
      });
      const second = reader.buildSyncBatch(4, 2, first.mutationCursor);
      expect(second.messages.map((m) => m.id)).toEqual([3, 4]);
      const final = reader.buildSyncBatch(4, 2, second.mutationCursor);
      expect(final).toMatchObject({
        cursor: 4,
        mutationCursor: 0,
        mutationHasMore: false,
        messages: [],
      });
      db.exec("UPDATE message SET text = 'second edit', date_edited = 1234567891 WHERE ROWID = 1");
      const next = reader.buildSyncBatch(4, 2, final.mutationCursor);
      expect(next.messages[0]).toMatchObject({
        text: "second edit",
        mutationStamp: "1234567891:0",
      });
      expect(next.messages[0].mutationStamp).not.toBe(first.messages[0].mutationStamp);
    } finally {
      reader.close();
      db.close();
    }
  });

  it("reads current attributed text for edits and clears unsent attachments", () => {
    const path = createSyntheticChatDb(1, { attachmentRowIds: [1] });
    const db = new DatabaseSync(path);
    db.exec(
      "ALTER TABLE message ADD COLUMN date_edited INTEGER; ALTER TABLE message ADD COLUMN date_retracted INTEGER",
    );
    const text = "current edit";
    const body = Buffer.concat([
      Buffer.from("NSString"),
      Buffer.from([0x2b, text.length]),
      Buffer.from(text),
      Buffer.from([0x86, 0x84]),
    ]);
    db.prepare("UPDATE message SET attributedBody = ?, date_edited = 1").run(body);
    const reader = new IMessageReader(path);
    try {
      expect(reader.buildSyncBatch(0).messages[0].text).toBe(text);
      db.exec("UPDATE message SET date_retracted = 2");
      expect(reader.buildSyncBatch(1).messages[0]).toMatchObject({
        text: null,
        attachments: [],
        reactions: [],
        hasAttachments: false,
      });
    } finally {
      reader.close();
      db.close();
    }
  });

  it("marks multi-page initial syncs as full until the final page", () => {
    const chatDbPath = createSyntheticChatDb(650);
    const callHistoryPath = createSyntheticCallHistoryDb();
    const repoRoot = createTempDir("cued-imessage-repo-");
    const env = { CUED_IMESSAGE_DB_PATH: chatDbPath };

    const first = buildIMessageSyncBundle({
      path: chatDbPath,
      callHistoryPath,
      limit: 500,
      env,
      repoRoot,
    });
    expect(first.hasMore).toBe(true);
    expect(first.syncMode).toBe("full");
    expect(first.sourceCursor).toEqual({ rowId: 500, callPk: 0, mutationRowId: 0 });
    expect(first.continuation).toEqual({
      reason: "account_pagination",
      detail: "iMessage message or call batch limit was reached",
    });

    const second = buildIMessageSyncBundle({
      path: chatDbPath,
      callHistoryPath,
      lastRowId: 500,
      limit: 500,
      env,
      repoRoot,
    });
    expect(second.hasMore).toBe(false);
    expect(second.syncMode).toBe("incremental");
    expect(second.sourceCursor).toEqual({ rowId: 650, callPk: 0, mutationRowId: 0 });
  });

  it("keeps paging when the fetched batch includes filtered tapback rows", () => {
    const chatDbPath = createSyntheticChatDb(650, { filteredRowIds: [500] });
    const callHistoryPath = createSyntheticCallHistoryDb();
    const repoRoot = createTempDir("cued-imessage-repo-");
    const env = { CUED_IMESSAGE_DB_PATH: chatDbPath };

    const first = buildIMessageSyncBundle({
      path: chatDbPath,
      callHistoryPath,
      limit: 500,
      env,
      repoRoot,
    });
    expect(first.rawEvents.some((event) => event.entityKind === "message")).toBe(true);
    expect(first.hasMore).toBe(true);
    expect(first.sourceCursor).toEqual({ rowId: 500, callPk: 0, mutationRowId: 0 });

    const second = buildIMessageSyncBundle({
      path: chatDbPath,
      callHistoryPath,
      lastRowId: 500,
      limit: 500,
      env,
      repoRoot,
    });
    expect(second.hasMore).toBe(false);
    expect(second.syncMode).toBe("incremental");
    expect(second.sourceCursor).toEqual({ rowId: 650, callPk: 0, mutationRowId: 0 });
  });

  it("projects iMessage attachment metadata when the chat db has local attachment rows", () => {
    const chatDbPath = createSyntheticChatDb(1, { attachmentRowIds: [1] });
    const callHistoryPath = createSyntheticCallHistoryDb();
    const repoRoot = createTempDir("cued-imessage-repo-");
    const env = { CUED_IMESSAGE_DB_PATH: chatDbPath };

    const bundle = buildIMessageSyncBundle({
      path: chatDbPath,
      callHistoryPath,
      env,
      repoRoot,
    });

    const messageEvent = bundle.rawEvents.find((event) => event.entityKind === "message");
    expect(messageEvent?.payload).toEqual(
      expect.objectContaining({
        attachments: [
          expect.objectContaining({
            kind: "file",
            filename: "file-1.pdf",
            local_path: "~/Library/Messages/Attachments/1/file-1.pdf",
            mime_type: "application/pdf",
            access_kind: "local_path",
          }),
        ],
      }),
    );
  });

  it("projects local call history as call raw events and maps matching direct chats", () => {
    const chatDbPath = createSyntheticChatDb(1);
    const callHistoryPath = createSyntheticCallHistoryDb([
      {
        pk: 7,
        uniqueId: "call-7",
        dateValue: 10,
        durationSeconds: 75,
        address: "+14155550123",
        serviceProvider: "com.apple.FaceTime",
        callType: 8,
        originated: 0,
        answered: 1,
      },
    ]);
    const repoRoot = createTempDir("cued-imessage-repo-");
    const env = { CUED_IMESSAGE_DB_PATH: chatDbPath };

    const bundle = buildIMessageSyncBundle({
      path: chatDbPath,
      callHistoryPath,
      env,
      repoRoot,
    });

    const callEvent = bundle.rawEvents.find((event) => event.entityKind === "call");
    expect(callEvent?.payload).toEqual(
      expect.objectContaining({
        sourceCallKey: "call-7",
        sourceConversationKey: "1",
        provider: "facetime",
        medium: "video",
        status: "completed",
        primaryRemoteSourceKey: "imessage:+14155550123",
        durationSeconds: 75,
      }),
    );
    expect(bundle.sourceCursor).toEqual({ rowId: 1, callPk: 7, mutationRowId: 0 });
  });

  it("keeps short unanswered outgoing calls as canceled instead of completed", () => {
    const chatDbPath = createSyntheticChatDb(1);
    const callHistoryPath = createSyntheticCallHistoryDb([
      {
        pk: 8,
        uniqueId: "call-8",
        dateValue: 12,
        durationSeconds: 3,
        address: "+14155550123",
        serviceProvider: "com.apple.FaceTime",
        callType: 8,
        originated: 1,
        answered: 0,
      },
    ]);
    const repoRoot = createTempDir("cued-imessage-repo-");
    const env = { CUED_IMESSAGE_DB_PATH: chatDbPath };

    const bundle = buildIMessageSyncBundle({
      path: chatDbPath,
      callHistoryPath,
      env,
      repoRoot,
    });

    const callEvent = bundle.rawEvents.find((event) => event.entityKind === "call");
    expect(callEvent?.payload).toEqual(
      expect.objectContaining({
        sourceCallKey: "call-8",
        status: "canceled",
        direction: "outgoing",
        durationSeconds: 3,
      }),
    );
  });

  it("loads call history without chat db mapping when the messages db is missing", () => {
    const callHistoryPath = createSyntheticCallHistoryDb([
      {
        pk: 9,
        uniqueId: "call-9",
        dateValue: 14,
        durationSeconds: 0,
        address: "+14155550123",
      },
    ]);
    const batch = loadCallHistoryBatch({
      path: callHistoryPath,
      chatDbPath: join(createTempDir("cued-imessage-repo-"), "missing-chat.db"),
    });

    expect(batch.calls).toContainEqual(
      expect.objectContaining({
        sourceCallKey: "call-9",
        sourceConversationKey: "call:imessage:+14155550123",
        remoteSourceKey: "imessage:+14155550123",
      }),
    );
  });

  it("preserves non-dialable caller labels in synthetic identities", () => {
    const callHistoryPath = createSyntheticCallHistoryDb([
      {
        pk: 10,
        uniqueId: "call-10",
        dateValue: 16,
        durationSeconds: 0,
        address: "Unknown",
      },
    ]);
    const batch = loadCallHistoryBatch({
      path: callHistoryPath,
      chatDbPath: join(createTempDir("cued-imessage-repo-"), "missing-chat.db"),
    });

    expect(batch.calls).toContainEqual(
      expect.objectContaining({
        sourceCallKey: "call-10",
        sourceConversationKey: "call:imessage:Unknown",
        remoteSourceKey: "imessage:Unknown",
        remoteAddress: "Unknown",
      }),
    );
  });

  it("prefers the most recently active direct chat when duplicates share a handle", () => {
    const chatDbPath = createSyntheticChatDb(1);
    const db = new DatabaseSync(chatDbPath);
    try {
      db.prepare("INSERT INTO chat (chat_identifier, display_name) VALUES (?, ?)").run(
        "chat-2",
        null,
      );
      db.prepare("INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)").run(2, 1);
      db.prepare(`
        INSERT INTO message (
          guid,
          handle_id,
          text,
          attributedBody,
          date,
          is_from_me,
          is_sent,
          is_delivered,
          is_read,
          date_read,
          error,
          cache_has_attachments,
          item_type,
          associated_message_type,
          associated_message_emoji,
          associated_message_guid
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        "message-2",
        1,
        "older duplicate thread",
        null,
        500_000_000,
        0,
        1,
        1,
        0,
        null,
        0,
        0,
        0,
        0,
        null,
        null,
      );
      db.prepare("INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)").run(2, 2);
    } finally {
      db.close();
    }

    const callHistoryPath = createSyntheticCallHistoryDb([
      {
        pk: 11,
        uniqueId: "call-11",
        dateValue: 18,
        durationSeconds: 30,
        address: "+14155550123",
        serviceProvider: "com.apple.Telephony",
        callType: 16,
        originated: 0,
        answered: 1,
      },
    ]);

    const bundle = buildIMessageSyncBundle({
      path: chatDbPath,
      callHistoryPath,
      env: { CUED_IMESSAGE_DB_PATH: chatDbPath },
      repoRoot: createTempDir("cued-imessage-repo-"),
    });

    const callEvent = bundle.rawEvents.find((event) => event.entityKind === "call");
    expect(callEvent?.payload).toEqual(
      expect.objectContaining({
        sourceCallKey: "call-11",
        sourceConversationKey: "1",
      }),
    );
  });

  it("recovers blank message text from typed attributedBody strings", () => {
    const chatDbPath = createSyntheticChatDb(1);
    const db = new DatabaseSync(chatDbPath);
    const attributedBody = Buffer.concat([
      Buffer.from("bplist00NSString"),
      Buffer.from([0x01, 0x2b, 0x1e]),
      Buffer.from("Recovered from attributed body"),
      Buffer.from([0x86, 0x84]),
    ]);
    try {
      db.prepare("UPDATE message SET text = NULL, attributedBody = ? WHERE ROWID = 1").run(
        attributedBody,
      );
    } finally {
      db.close();
    }

    const reader = new IMessageReader(chatDbPath);
    try {
      const batch = reader.buildSyncBatch(0, 10);

      expect(batch.messages[0]?.text).toBe("Recovered from attributed body");
    } finally {
      reader.close();
    }
  });

  it("does not replace existing message text with attributedBody text", () => {
    const chatDbPath = createSyntheticChatDb(1);
    const db = new DatabaseSync(chatDbPath);
    const attributedBody = Buffer.concat([
      Buffer.from("bplist00NSString"),
      Buffer.from([0x01, 0x2b, 0x15]),
      Buffer.from("attributed body value"),
      Buffer.from([0x86, 0x84]),
    ]);
    try {
      db.prepare("UPDATE message SET text = ?, attributedBody = ? WHERE ROWID = 1").run(
        "sqlite text value",
        attributedBody,
      );
    } finally {
      db.close();
    }

    const reader = new IMessageReader(chatDbPath);
    try {
      const batch = reader.buildSyncBatch(0, 10);

      expect(batch.messages[0]?.text).toBe("sqlite text value");
    } finally {
      reader.close();
    }
  });
});
