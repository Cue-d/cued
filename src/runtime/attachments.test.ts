import { execFileSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CUED_DAEMON_LOG_PATH } from "../core/config.js";
import { CuedDatabase } from "../db/database.js";
import {
  buildPinnedLookup,
  fetchAttachment,
  listAttachments,
  resolveRemoteAttachmentFetchPolicy,
  searchAttachments,
} from "./attachments.js";
import { resolveMacOSNativeBinary } from "./native-binary.js";

// Synthetic PDF using only ASCII so string lengths are byte offsets.
function pdfFixture(text: string) {
  const stream = text ? `BT /F1 12 Tf 20 100 Td (${text}) Tj ET` : "0 0 100 100 re f";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const count = objects.length + 1;
  return (
    pdf +
    `xref\n0 ${count}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Root 1 0 R /Size ${count} >>\nstartxref\n${pdf.length}\n%%EOF\n`
  );
}

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(),
}));

describe("attachment service", () => {
  const lookupMock = vi.mocked(lookup);
  const tempDirs: string[] = [];
  const cleanupPaths: string[] = [];
  const originalHome = homedir();

  afterEach(() => {
    vi.unstubAllEnvs();
    lookupMock.mockReset();
    vi.mocked(homedir).mockReturnValue(originalHome);
    while (cleanupPaths.length > 0) {
      const path = cleanupPaths.pop();
      if (path) {
        rmSync(path, { force: true });
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createDb(): CuedDatabase {
    const dir = mkdtempSync(join(tmpdir(), "cued-attachments-db-"));
    tempDirs.push(dir);
    const db = new CuedDatabase(join(dir, "local.db"));
    db.migrate();
    return db;
  }

  function sqlite(db: CuedDatabase) {
    return (
      db as unknown as {
        sqlite: {
          prepare: (sql: string) => {
            run: (...params: unknown[]) => void;
          };
        };
      }
    ).sqlite;
  }

  it("only uses credentialed fetches for provider-owned attachment URLs", () => {
    expect(resolveRemoteAttachmentFetchPolicy("slack", "https://files.slack.com/files-pri/x")).toBe(
      "slack-authenticated",
    );
    expect(resolveRemoteAttachmentFetchPolicy("slack", "https://example.com/unfurl.png")).toBe(
      "external",
    );
    expect(
      resolveRemoteAttachmentFetchPolicy("linkedin", "https://www.linkedin.com/dms/file"),
    ).toBe("linkedin-authenticated");
    expect(resolveRemoteAttachmentFetchPolicy("linkedin", "https://media.licdn.com/image")).toBe(
      "external",
    );
  });

  it("returns pinned DNS results in single-address and all-address lookup forms", () => {
    const pinnedLookup = buildPinnedLookup({ address: "93.184.216.34", family: 4 });

    const singleResults: unknown[] = [];
    pinnedLookup("attachments.example.test", {}, (error, address, family) => {
      singleResults.push({ error, address, family });
    });
    expect(singleResults).toEqual([
      {
        error: null,
        address: "93.184.216.34",
        family: 4,
      },
    ]);

    const allResults: unknown[] = [];
    pinnedLookup("attachments.example.test", { all: true }, (error, addresses) => {
      allResults.push({ error, addresses });
    });
    expect(allResults).toEqual([
      {
        error: null,
        addresses: [{ address: "93.184.216.34", family: 4 }],
      },
    ]);
  });

  function seedLocalAttachment(filename: string, mimeType: string, data: string) {
    const db = createDb();
    const homeDir = mkdtempSync(join(tmpdir(), "cued-attachments-src-"));
    tempDirs.push(homeDir);
    vi.mocked(homedir).mockReturnValue(homeDir);

    const attachmentDir = join(homeDir, "Library", "Messages", "Attachments");
    mkdirSync(attachmentDir, { recursive: true });
    const sourcePath = join(attachmentDir, filename);
    writeFileSync(sourcePath, data);

    const timestamp = Date.now();
    const sql = sqlite(db);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, NULL, 'dm', 1, 'iMessage', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run("conversation-1", "source-conversation-1", "Thread", timestamp, timestamp);
    sql
      .prepare(
        `
        INSERT INTO messages (
          id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
          sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
          content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
          is_edited, attachment_count, reaction_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'iMessage', 'delivered', 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
      `,
      )
      .run("message-1", "platform-message-1", "conversation-1", timestamp, timestamp, timestamp);
    sql
      .prepare(
        `
        INSERT INTO message_attachments (
          id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
          title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
          preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'imessage', 'local', ?, 'file', ?, ?, 'Note', ?, NULL, ?, NULL, 'local_path', ?, NULL, 'available', '{}', '{}', ?, ?)
      `,
      )
      .run(
        "attachment-1",
        "message-1",
        "source-attachment-1",
        mimeType,
        filename,
        sourcePath,
        Buffer.byteLength(data),
        JSON.stringify({ path: sourcePath }),
        timestamp,
        timestamp,
      );

    return db;
  }

  it("fetches a local attachment into cache, extracts text, and makes it searchable", async () => {
    const db = seedLocalAttachment("note.txt", "text/plain", "attachment alpha beta gamma\n");
    const listed = listAttachments(db, { messageId: "message-1" });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.attachment.access_kind).toBe("local_path");

    const fetched = await fetchAttachment(db, {
      attachmentId: "attachment-1",
    });
    if (fetched.localPath) {
      cleanupPaths.push(fetched.localPath);
    }
    expect(fetched.cacheHit).toBe(false);
    expect(fetched.localPath).toBeTruthy();
    expect(fetched.content).toEqual(
      expect.objectContaining({
        status: "ready",
        hasText: true,
      }),
    );

    const second = await fetchAttachment(db, {
      attachmentId: "attachment-1",
    });
    expect(second.cacheHit).toBe(true);

    const searchResults = searchAttachments(db, { query: "alpha" });
    expect(searchResults).toEqual([
      expect.objectContaining({
        attachmentId: "attachment-1",
        messageId: "message-1",
      }),
    ]);

    db.close();
  });

  function stubPDFHelper(response: string) {
    const dir = mkdtempSync(join(tmpdir(), "cued-pdf-helper-"));
    tempDirs.push(dir);
    const path = join(dir, "helper");
    writeFileSync(
      path,
      `#!/bin/sh
[ "$1" = attachments ] && [ "$2" = pdf-text ] && [ -f "$3" ] || exit 1
printf '%s' "$FAKE_PDF_OUTPUT"
`,
      { mode: 0o700 },
    );
    vi.stubEnv("FAKE_PDF_OUTPUT", response);
    vi.stubEnv("CUED_NATIVE_BINARY", path);
  }

  it("keeps malformed PDF output private and backs off before retrying cached bytes", async () => {
    const db = seedLocalAttachment("scan", "application/pdf; version=1.7", pdfFixture("test"));
    const input = { attachmentId: "attachment-1" };
    try {
      stubPDFHelper('{"text":"synthetic-secret');
      const failed = await fetchAttachment(db, input);
      expect(failed.cache?.status).toBe("ready");
      expect(failed.content).toMatchObject({
        status: "failed",
        hasText: false,
        lastError: "PDF text extraction failed",
      });
      const log = existsSync(CUED_DAEMON_LOG_PATH)
        ? readFileSync(CUED_DAEMON_LOG_PATH, "utf8")
        : "";
      expect(log).not.toContain("synthetic-secret");
      stubPDFHelper('{"text":"recovered","truncated":false}');
      expect((await fetchAttachment(db, input)).content?.status).toBe("failed");
      sqlite(db)
        .prepare("UPDATE attachment_content SET updated_at = ?")
        .run(Date.now() - 60_001);
      expect((await fetchAttachment(db, { ...input, extractText: false })).content?.status).toBe(
        "failed",
      );
      expect(await fetchAttachment(db, input)).toMatchObject({
        cacheHit: true,
        content: { status: "ready", hasText: true },
      });
      expect(searchAttachments(db, { query: "recovered" })).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("uses the provider's PDF filename on deferred extraction, even with generic MIME", async () => {
    const db = seedLocalAttachment("download.bin", "application/octet-stream", "");
    const input = { attachmentId: "attachment-1" };
    try {
      sqlite(db)
        .prepare(`UPDATE message_attachments SET access_kind = 'provider_fetch',
        local_path = NULL, access_ref_json = '{}'`)
        .run();
      const cached = await fetchAttachment(db, {
        ...input,
        extractText: false,
        providerFetchers: {
          imessage: async () => ({
            filename: "report.PDF",
            buffer: Buffer.from(pdfFixture("report")),
          }),
        },
      });
      expect(cached.content).toBeNull();
      expect(cached.localPath).toMatch(/\.pdf$/);
      stubPDFHelper('{"text":"indexable","truncated":false}');
      expect(await fetchAttachment(db, input)).toMatchObject({
        cacheHit: true,
        content: { status: "ready", hasText: true },
      });
      expect(searchAttachments(db, { query: "indexable" })).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  const helper = process.platform === "darwin" ? resolveMacOSNativeBinary(undefined) : null;
  describe.runIf(helper)("native PDF extraction", () => {
    it("searches text from a newly cached PDF and honors character limits", async () => {
      const db = seedLocalAttachment("file.pdf", "application/pdf", pdfFixture("Pinewood violet"));
      try {
        const result = await fetchAttachment(db, { attachmentId: "attachment-1" });
        expect(result.content).toMatchObject({ status: "ready", hasText: true });
        expect(db.getAttachmentContent("attachment-1")?.extractor).toBe("pdfkit");
        expect(searchAttachments(db, { query: "violet" })).toMatchObject([
          { attachmentId: "attachment-1", messageId: "message-1" },
        ]);
        const partial = execFileSync(helper!, ["attachments", "pdf-text", result.localPath!, "4"], {
          encoding: "utf8",
        });
        expect(JSON.parse(partial)).toEqual({ text: "Pine", truncated: true });
      } finally {
        db.close();
      }
    });

    it("retries a cached Spotlight miss on demand, respecting --no-extract", async () => {
      const db = seedLocalAttachment("file.pdf", "application/pdf", pdfFixture("Pinewood saffron"));
      try {
        const input = { attachmentId: "attachment-1", extractText: false };
        expect((await fetchAttachment(db, input)).content).toBeNull();
        db.upsertAttachmentContent({ attachmentId: input.attachmentId, status: "unsupported" });
        expect((await fetchAttachment(db, input)).content?.status).toBe("unsupported");
        const fetched = await fetchAttachment(db, { attachmentId: input.attachmentId });
        expect(fetched).toMatchObject({
          cacheHit: true,
          content: { status: "ready", hasText: true },
        });
        expect(searchAttachments(db, { query: "saffron" })).toHaveLength(1);
      } finally {
        db.close();
      }
    });

    it("keeps a graphics-only PDF cached without indexing raw PDF syntax", async () => {
      const db = seedLocalAttachment("file.pdf", "application/pdf", pdfFixture(""));
      try {
        const input = { attachmentId: "attachment-1" };
        const result = await fetchAttachment(db, input);
        expect(result.cache?.status).toBe("ready");
        expect(result.content).toMatchObject({ status: "unsupported", hasText: false });
        expect(searchAttachments(db, { query: "Helvetica" })).toEqual([]);
        const write = vi.spyOn(db, "upsertAttachmentContent");
        expect((await fetchAttachment(db, input)).cacheHit).toBe(true);
        expect(write).not.toHaveBeenCalled();
      } finally {
        db.close();
      }
    });
  });

  it("extracts text using provider-fetched MIME metadata", async () => {
    const db = createDb();
    const timestamp = Date.now();
    const sql = sqlite(db);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'gmail', 'default', ?, NULL, 'dm', 1, 'Gmail', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run(
        "conversation-provider-text",
        "source-conversation-provider-text",
        "Thread",
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO messages (
          id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
          sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
          content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
          is_edited, attachment_count, reaction_count, created_at, updated_at
        ) VALUES (?, 'gmail', 'default', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'Gmail', NULL, 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
      `,
      )
      .run(
        "message-provider-text",
        "platform-message-provider-text",
        "conversation-provider-text",
        timestamp,
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO message_attachments (
          id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
          title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
          preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'gmail', 'default', ?, 'file', 'application/vnd.google-apps.document', 'remote-doc.gdoc', 'Remote Doc', NULL, NULL, ?, NULL, 'provider_fetch', ?, NULL, 'available', '{}', '{}', ?, ?)
      `,
      )
      .run(
        "attachment-provider-text",
        "message-provider-text",
        "source-attachment-provider-text",
        43,
        JSON.stringify({ messageId: "message-provider-text", attachmentId: "provider-attachment" }),
        timestamp,
        timestamp,
      );

    const fetched = await fetchAttachment(db, {
      attachmentId: "attachment-provider-text",
      providerFetchers: {
        gmail: async () => ({
          buffer: Buffer.from("<html><body>provider text alpha</body></html>", "utf8"),
          mimeType: "text/html",
          filename: "remote-doc.html",
        }),
      },
    });
    if (fetched.localPath) {
      cleanupPaths.push(fetched.localPath);
    }

    expect(fetched.content).toEqual(
      expect.objectContaining({
        status: "ready",
        hasText: true,
      }),
    );
    expect(searchAttachments(db, { query: "alpha" })).toEqual([
      expect.objectContaining({ attachmentId: "attachment-provider-text" }),
    ]);

    db.close();
  });

  it("returns cache metadata for the requested non-default variant", async () => {
    const db = createDb();
    const homeDir = mkdtempSync(join(tmpdir(), "cued-attachments-variant-"));
    tempDirs.push(homeDir);
    vi.mocked(homedir).mockReturnValue(homeDir);

    const attachmentDir = join(homeDir, "Library", "Messages", "Attachments");
    mkdirSync(attachmentDir, { recursive: true });
    const sourcePath = join(attachmentDir, "variant.txt");
    writeFileSync(sourcePath, "variant attachment\n");

    const timestamp = Date.now();
    const sql = sqlite(db);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, NULL, 'dm', 1, 'iMessage', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run("conversation-variant", "source-conversation-variant", "Thread", timestamp, timestamp);
    sql
      .prepare(
        `
        INSERT INTO messages (
          id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
          sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
          content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
          is_edited, attachment_count, reaction_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'iMessage', 'delivered', 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
      `,
      )
      .run(
        "message-variant",
        "platform-message-variant",
        "conversation-variant",
        timestamp,
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO message_attachments (
          id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
          title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
          preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'imessage', 'local', ?, 'file', 'text/plain', 'variant.txt', 'Variant', ?, NULL, ?, NULL, 'local_path', ?, NULL, 'available', '{}', '{}', ?, ?)
      `,
      )
      .run(
        "attachment-variant",
        "message-variant",
        "source-attachment-variant",
        sourcePath,
        19,
        JSON.stringify({ path: sourcePath }),
        timestamp,
        timestamp,
      );

    const fetched = await fetchAttachment(db, {
      attachmentId: "attachment-variant",
      variant: "preview",
    });

    if (fetched.localPath) {
      cleanupPaths.push(fetched.localPath);
    }
    expect(fetched.cache?.variant).toBe("preview");
    expect(fetched.cacheHit).toBe(false);

    const second = await fetchAttachment(db, {
      attachmentId: "attachment-variant",
      variant: "preview",
    });
    expect(second.cacheHit).toBe(true);
    expect(second.cache?.variant).toBe("preview");

    db.close();
  });

  it("expands home-relative access_ref paths when fetching local attachments", async () => {
    const db = createDb();
    const homeDir = mkdtempSync(join(tmpdir(), "cued-attachments-home-"));
    tempDirs.push(homeDir);
    vi.mocked(homedir).mockReturnValue(homeDir);

    const attachmentDir = join(homeDir, "Library", "Messages", "Attachments");
    mkdirSync(attachmentDir, { recursive: true });
    const sourcePath = join(attachmentDir, "note.txt");
    writeFileSync(sourcePath, "attachment from tilde path\n");

    const timestamp = Date.now();
    const sql = sqlite(db);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, NULL, 'dm', 1, 'iMessage', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run("conversation-2", "source-conversation-2", "Thread", timestamp, timestamp);
    sql
      .prepare(
        `
        INSERT INTO messages (
          id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
          sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
          content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
          is_edited, attachment_count, reaction_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'iMessage', 'delivered', 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
      `,
      )
      .run("message-2", "platform-message-2", "conversation-2", timestamp, timestamp, timestamp);
    sql
      .prepare(
        `
        INSERT INTO message_attachments (
          id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
          title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
          preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'imessage', 'local', ?, 'file', 'text/plain', 'note.txt', 'Note', ?, NULL, ?, NULL, 'local_path', ?, NULL, 'available', '{}', '{}', ?, ?)
      `,
      )
      .run(
        "attachment-2",
        "message-2",
        "source-attachment-2",
        "~/Library/Messages/Attachments/note.txt",
        27,
        JSON.stringify({ path: "~/Library/Messages/Attachments/note.txt" }),
        timestamp,
        timestamp,
      );

    const fetched = await fetchAttachment(db, {
      attachmentId: "attachment-2",
    });
    if (fetched.localPath) {
      cleanupPaths.push(fetched.localPath);
    }
    expect(fetched.localPath).toBeTruthy();
    expect(fetched.content).toEqual(
      expect.objectContaining({
        status: "ready",
        hasText: true,
      }),
    );

    db.close();
  });

  it("marks the cache entry as failed when payload acquisition throws", async () => {
    const db = createDb();
    const timestamp = Date.now();
    const sql = sqlite(db);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, NULL, 'dm', 1, 'iMessage', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run("conversation-3", "source-conversation-3", "Thread", timestamp, timestamp);
    sql
      .prepare(
        `
        INSERT INTO messages (
          id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
          sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
          content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
          is_edited, attachment_count, reaction_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'iMessage', 'delivered', 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
      `,
      )
      .run("message-3", "platform-message-3", "conversation-3", timestamp, timestamp, timestamp);
    sql
      .prepare(
        `
        INSERT INTO message_attachments (
          id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
          title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
          preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'imessage', 'local', ?, 'file', 'text/plain', 'missing.txt', 'Missing', ?, NULL, ?, NULL, 'local_path', ?, NULL, 'available', '{}', '{}', ?, ?)
      `,
      )
      .run(
        "attachment-3",
        "message-3",
        "source-attachment-3",
        "/definitely/missing/path.txt",
        0,
        JSON.stringify({ path: "/definitely/missing/path.txt" }),
        timestamp,
        timestamp,
      );

    await expect(
      fetchAttachment(db, {
        attachmentId: "attachment-3",
      }),
    ).rejects.toThrow("Attachment source path does not exist");

    const cacheEntry = db.getAttachmentCacheEntry("attachment-3", "original");
    expect(cacheEntry).toEqual(
      expect.objectContaining({
        status: "failed",
      }),
    );
    expect(cacheEntry?.last_error).toContain("Attachment source path does not exist");

    db.close();
  });

  it("rejects localhost remote attachment URLs before fetching", async () => {
    const db = createDb();
    const timestamp = Date.now();
    const sql = sqlite(db);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'discord', 'default', ?, NULL, 'dm', 1, 'Discord', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run("conversation-remote", "source-conversation-remote", "Thread", timestamp, timestamp);
    sql
      .prepare(
        `
        INSERT INTO messages (
          id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
          sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
          content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
          is_edited, attachment_count, reaction_count, created_at, updated_at
        ) VALUES (?, 'discord', 'default', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'Discord', NULL, 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
      `,
      )
      .run(
        "message-remote",
        "platform-message-remote",
        "conversation-remote",
        timestamp,
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO message_attachments (
          id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
          title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
          preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'discord', 'default', ?, 'file', 'text/plain', 'note.txt', 'Note', NULL, ?, NULL, NULL, 'remote_url', ?, NULL, 'available', '{}', '{}', ?, ?)
      `,
      )
      .run(
        "attachment-remote",
        "message-remote",
        "source-attachment-remote",
        "http://localhost:9/note.txt",
        JSON.stringify({ url: "http://localhost:9/note.txt" }),
        timestamp,
        timestamp,
      );

    await expect(fetchAttachment(db, { attachmentId: "attachment-remote" })).rejects.toThrow(
      "Attachment URL host is not allowed",
    );

    const cacheEntry = db.getAttachmentCacheEntry("attachment-remote", "original");
    expect(cacheEntry?.status).toBe("failed");
    expect(cacheEntry?.last_error).toContain("Attachment URL host is not allowed");

    db.close();
  });

  it("rejects private IP remote attachment URLs before fetching", async () => {
    const db = createDb();
    const timestamp = Date.now();
    const sql = sqlite(db);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'discord', 'default', ?, NULL, 'dm', 1, 'Discord', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run("conversation-private", "source-conversation-private", "Thread", timestamp, timestamp);
    sql
      .prepare(
        `
        INSERT INTO messages (
          id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
          sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
          content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
          is_edited, attachment_count, reaction_count, created_at, updated_at
        ) VALUES (?, 'discord', 'default', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'Discord', NULL, 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
      `,
      )
      .run(
        "message-private",
        "platform-message-private",
        "conversation-private",
        timestamp,
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO message_attachments (
          id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
          title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
          preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'discord', 'default', ?, 'file', 'text/plain', 'note.txt', 'Note', NULL, ?, NULL, NULL, 'remote_url', ?, NULL, 'available', '{}', '{}', ?, ?)
      `,
      )
      .run(
        "attachment-private",
        "message-private",
        "source-attachment-private",
        "http://[::1]/note.txt",
        JSON.stringify({ url: "http://[::1]/note.txt" }),
        timestamp,
        timestamp,
      );

    await expect(fetchAttachment(db, { attachmentId: "attachment-private" })).rejects.toThrow(
      "Attachment URL host is not allowed",
    );

    db.close();
  });

  it("rejects IPv4-mapped IPv6 remote attachment URLs before fetching", async () => {
    const db = createDb();
    const timestamp = Date.now();
    const sql = sqlite(db);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'discord', 'default', ?, NULL, 'dm', 1, 'Discord', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run(
        "conversation-mapped-ip",
        "source-conversation-mapped-ip",
        "Thread",
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO messages (
          id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
          sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
          content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
          is_edited, attachment_count, reaction_count, created_at, updated_at
        ) VALUES (?, 'discord', 'default', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'Discord', NULL, 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
      `,
      )
      .run(
        "message-mapped-ip",
        "platform-message-mapped-ip",
        "conversation-mapped-ip",
        timestamp,
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO message_attachments (
          id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
          title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
          preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'discord', 'default', ?, 'file', 'text/plain', 'note.txt', 'Note', NULL, ?, NULL, NULL, 'remote_url', ?, NULL, 'available', '{}', '{}', ?, ?)
      `,
      )
      .run(
        "attachment-mapped-ip",
        "message-mapped-ip",
        "source-attachment-mapped-ip",
        "http://[::ffff:7f00:1]/note.txt",
        JSON.stringify({ url: "http://[::ffff:7f00:1]/note.txt" }),
        timestamp,
        timestamp,
      );

    await expect(fetchAttachment(db, { attachmentId: "attachment-mapped-ip" })).rejects.toThrow(
      "Attachment URL host is not allowed",
    );

    db.close();
  });

  it("rejects remote attachment hosts that resolve to private IPs before fetching", async () => {
    const db = createDb();
    const timestamp = Date.now();
    const sql = sqlite(db);
    lookupMock.mockResolvedValue([{ address: "100.67.40.45", family: 4 }] as never);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'discord', 'default', ?, NULL, 'dm', 1, 'Discord', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run(
        "conversation-dns-private",
        "source-conversation-dns-private",
        "Thread",
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO messages (
          id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
          sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
          content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
          is_edited, attachment_count, reaction_count, created_at, updated_at
        ) VALUES (?, 'discord', 'default', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'Discord', NULL, 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
      `,
      )
      .run(
        "message-dns-private",
        "platform-message-dns-private",
        "conversation-dns-private",
        timestamp,
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO message_attachments (
          id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
          title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
          preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'discord', 'default', ?, 'file', 'text/plain', 'note.txt', 'Note', NULL, ?, NULL, NULL, 'remote_url', ?, NULL, 'available', '{}', '{}', ?, ?)
      `,
      )
      .run(
        "attachment-dns-private",
        "message-dns-private",
        "source-attachment-dns-private",
        "https://attachments.example.test/note.txt",
        JSON.stringify({ url: "https://attachments.example.test/note.txt" }),
        timestamp,
        timestamp,
      );

    await expect(fetchAttachment(db, { attachmentId: "attachment-dns-private" })).rejects.toThrow(
      "Attachment URL host is not allowed",
    );
    expect(lookupMock).toHaveBeenCalledWith("attachments.example.test", {
      all: true,
      verbatim: true,
    });

    db.close();
  });

  it("keeps a shared cached object on disk while another ready entry still references it", async () => {
    const db = createDb();
    const homeDir = mkdtempSync(join(tmpdir(), "cued-attachments-shared-"));
    tempDirs.push(homeDir);
    vi.mocked(homedir).mockReturnValue(homeDir);

    const attachmentDir = join(homeDir, "Library", "Messages", "Attachments");
    mkdirSync(attachmentDir, { recursive: true });
    const sourcePath = join(attachmentDir, "shared.txt");
    writeFileSync(sourcePath, "shared cache payload\n");

    const timestamp = Date.now();
    const sql = sqlite(db);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, NULL, 'dm', 1, 'iMessage', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run("conversation-shared", "source-conversation-shared", "Thread", timestamp, timestamp);

    for (const suffix of ["a", "b"]) {
      sql
        .prepare(
          `
          INSERT INTO messages (
            id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
            sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
            content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
            is_edited, attachment_count, reaction_count, created_at, updated_at
          ) VALUES (?, 'imessage', 'local', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'iMessage', 'delivered', 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
        `,
        )
        .run(
          `message-shared-${suffix}`,
          `platform-message-shared-${suffix}`,
          "conversation-shared",
          timestamp,
          timestamp,
          timestamp,
        );
      sql
        .prepare(
          `
          INSERT INTO message_attachments (
            id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
            title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
            preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
          ) VALUES (?, ?, 'imessage', 'local', ?, 'file', 'text/plain', 'shared.txt', 'Shared', ?, NULL, ?, NULL, 'local_path', ?, NULL, 'available', '{}', '{}', ?, ?)
        `,
        )
        .run(
          `attachment-shared-${suffix}`,
          `message-shared-${suffix}`,
          `source-attachment-shared-${suffix}`,
          sourcePath,
          21,
          JSON.stringify({ path: sourcePath }),
          timestamp,
          timestamp,
        );
    }

    const first = await fetchAttachment(db, {
      attachmentId: "attachment-shared-a",
      cacheLimitBytes: 30,
    });
    const second = await fetchAttachment(db, {
      attachmentId: "attachment-shared-b",
      cacheLimitBytes: 30,
    });

    expect(first.localPath).toBeTruthy();
    expect(second.localPath).toBeTruthy();
    expect(first.localPath).toBe(second.localPath);

    const firstCache = db.getAttachmentCacheEntry("attachment-shared-a", "original");
    const secondCache = db.getAttachmentCacheEntry("attachment-shared-b", "original");

    expect(firstCache?.status).toBe("evicted");
    expect(secondCache?.status).toBe("ready");
    expect(secondCache?.cache_path).toBeTruthy();
    expect(secondCache?.cache_path).toBe(first.localPath);
    if (secondCache?.cache_path) {
      cleanupPaths.push(secondCache.cache_path);
      expect(existsSync(secondCache.cache_path)).toBe(true);
    }

    db.close();
  });

  it("keeps an explicitly allowed large fetch even when it exceeds the soft cache budget", async () => {
    const db = createDb();
    const homeDir = mkdtempSync(join(tmpdir(), "cued-attachments-allow-large-"));
    tempDirs.push(homeDir);
    vi.mocked(homedir).mockReturnValue(homeDir);

    const attachmentDir = join(homeDir, "Library", "Messages", "Attachments");
    mkdirSync(attachmentDir, { recursive: true });
    const sourcePath = join(attachmentDir, "large.txt");
    writeFileSync(sourcePath, "explicitly requested large payload\n");

    const timestamp = Date.now();
    const sql = sqlite(db);
    sql
      .prepare(
        `
        INSERT INTO conversations (
          id, platform, account_key, source_conversation_key, native_conversation_key, type, is_active,
          service, name, topic, participant_names, last_message_id, last_message_at, last_message_preview,
          unread_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, NULL, 'dm', 1, 'iMessage', ?, NULL, '', NULL, NULL, NULL, 0, ?, ?)
      `,
      )
      .run(
        "conversation-allow-large",
        "source-conversation-allow-large",
        "Thread",
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO messages (
          id, platform, account_key, platform_message_id, conversation_id, sender_contact_id,
          sender_source_key, sender_name, conversation_name, sent_at, service, status, is_from_me,
          content, delivered_at, read_at, edited_at, deleted_at, reply_to_message_id, is_deleted,
          is_edited, attachment_count, reaction_count, created_at, updated_at
        ) VALUES (?, 'imessage', 'local', ?, ?, NULL, NULL, 'Ben', 'Thread', ?, 'iMessage', 'delivered', 0, 'hello', NULL, NULL, NULL, NULL, NULL, 0, 0, 1, 0, ?, ?)
      `,
      )
      .run(
        "message-allow-large",
        "platform-message-allow-large",
        "conversation-allow-large",
        timestamp,
        timestamp,
        timestamp,
      );
    sql
      .prepare(
        `
        INSERT INTO message_attachments (
          id, message_id, platform, account_key, source_attachment_key, kind, mime_type, filename,
          title, local_path, remote_url, size_bytes, text_content, access_kind, access_ref_json,
          preview_ref_json, availability_status, provider_metadata_json, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'imessage', 'local', ?, 'file', 'text/plain', 'large.txt', 'Large', ?, NULL, ?, NULL, 'local_path', ?, NULL, 'available', '{}', '{}', ?, ?)
      `,
      )
      .run(
        "attachment-allow-large",
        "message-allow-large",
        "source-attachment-allow-large",
        sourcePath,
        35,
        JSON.stringify({ path: sourcePath }),
        timestamp,
        timestamp,
      );

    const fetched = await fetchAttachment(db, {
      attachmentId: "attachment-allow-large",
      allowLarge: true,
      cacheLimitBytes: 1,
    });
    if (fetched.localPath) {
      cleanupPaths.push(fetched.localPath);
    }

    expect(fetched.localPath).toBeTruthy();
    expect(existsSync(fetched.localPath ?? "")).toBe(true);
    expect(db.getAttachmentCacheEntry("attachment-allow-large", "original")).toEqual(
      expect.objectContaining({
        status: "ready",
      }),
    );

    db.close();
  });
});
