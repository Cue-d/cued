import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CUED_DAEMON_LOG_PATH } from "../core/config.js";
import { fetchAttachment, searchAttachments } from "./attachments.js";
import { attachmentFixtures, sqlite } from "./attachments-fixtures.js";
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

describe("PDF attachment text", () => {
  const { tempDirs, seedLocalAttachment } = attachmentFixtures();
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
});
