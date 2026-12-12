import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { promisify } from "node:util";
import type { AttachmentContentRow, CuedDatabase, MessageAttachmentRow } from "../db/database.js";
import { resolveMacOSNativeBinary } from "./native-binary.js";

const execFileAsync = promisify(execFile);
const PDF_RETRY_DELAY_MS = 60_000;
const PDF_PROCESS_OPTIONS = { timeout: 15_000, killSignal: "SIGKILL" } as const;
const MAX_BYTES = 25 * 1024 * 1024;
const MAX_CHARS = 5 * 1024 * 1024;
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/x-ndjson",
]);

interface AttachmentSource {
  localPath: string;
  mimeType: string | null;
  filename: string | null;
  previous?: AttachmentContentRow | null;
}

interface Extraction {
  extractor: "mdls" | "pdfkit" | "utf8" | null;
  status: "ready" | "unsupported" | "skipped_large" | "failed";
  textContent?: string;
  lastError?: string;
}

async function readPDFText(localPath: string, helper: string | null) {
  if (!helper) {
    // Source checkouts may not have compiled the macOS helper yet.
    const { stdout } = await execFileAsync(
      "/usr/bin/mdls",
      ["-raw", "-name", "kMDItemTextContent", localPath],
      PDF_PROCESS_OPTIONS,
    );
    const text = stdout.trim();
    return { extractor: "mdls" as const, text: text === "(null)" ? "" : text, truncated: false };
  }
  const { stdout } = await execFileAsync(
    helper,
    ["attachments", "pdf-text", localPath, String(MAX_CHARS)],
    {
      ...PDF_PROCESS_OPTIONS,
      // JSON escaping can take six bytes per UTF-16 unit.
      maxBuffer: 6 * MAX_CHARS + 1024,
    },
  );
  // The DB JSON decoder logs malformed input. Never log helper output or parse errors.
  const result: unknown = JSON.parse(stdout);
  if (
    !result ||
    typeof result !== "object" ||
    !("text" in result) ||
    typeof result.text !== "string" ||
    !("truncated" in result) ||
    typeof result.truncated !== "boolean"
  ) {
    throw new Error("Invalid PDF helper response");
  }
  return {
    extractor: "pdfkit" as const,
    text: result.text,
    truncated: result.truncated,
  };
}

async function extractPDF(localPath: string, helper: string | null): Promise<Extraction> {
  try {
    const { extractor, text, truncated } = await readPDFText(localPath, helper);
    const content = text.slice(0, MAX_CHARS).trim();
    return {
      extractor,
      status: content ? "ready" : "unsupported",
      textContent: content || undefined,
      lastError:
        truncated || text.length > MAX_CHARS
          ? "PDF text extraction reached its character or page limit"
          : undefined,
    };
  } catch {
    // Keep the cached bytes available if parsing fails or exceeds its time budget.
    return { extractor: null, status: "failed", lastError: "PDF text extraction failed" };
  }
}

async function extractText({
  localPath,
  mimeType,
  filename,
  previous,
}: AttachmentSource): Promise<Extraction | null> {
  if (previous && previous.status !== "failed" && previous.status !== "unsupported") return null;
  const mime = mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  // Provider filenames may only survive as the cached object's extension.
  const extension = extname(filename ?? "").toLowerCase();
  const pdf =
    mime === "application/pdf" ||
    extension === ".pdf" ||
    extname(localPath).toLowerCase() === ".pdf";
  const helper =
    pdf && (process.platform === "darwin" || process.env.CUED_NATIVE_BINARY)
      ? resolveMacOSNativeBinary(process.env.CUED_NATIVE_BINARY)
      : null;
  const canReadPDF = pdf && (helper !== null || process.platform === "darwin");
  if (previous) {
    // Retry old Spotlight misses once PDFKit is available. Back off on parser failures.
    const upgrade =
      previous.status === "unsupported" && previous.extractor !== "pdfkit" && helper !== null;
    const retry =
      previous.status === "failed" && Date.now() - previous.updated_at >= PDF_RETRY_DELAY_MS;
    if (!canReadPDF || !(upgrade || retry)) return null;
  }
  const size = statSync(localPath).size;
  if (size > MAX_BYTES) {
    return {
      extractor: null,
      status: "skipped_large",
      lastError: `Attachment text extraction skipped because file is too large (${size} bytes > ${MAX_BYTES} bytes)`,
    };
  }
  if (canReadPDF) return extractPDF(localPath, helper);
  if (
    !pdf &&
    (mime.startsWith("text/") ||
      TEXT_MIME_TYPES.has(mime) ||
      [".txt", ".md", ".markdown", ".json", ".csv", ".html", ".xml", ".log"].includes(extension))
  ) {
    const raw = readFileSync(localPath, "utf8");
    return {
      extractor: "utf8",
      status: "ready",
      textContent: raw.slice(0, MAX_CHARS),
      lastError:
        raw.length > MAX_CHARS
          ? `Attachment text was truncated to ${MAX_CHARS} characters`
          : undefined,
    };
  }
  return { extractor: null, status: "unsupported" };
}

export async function indexAttachmentText(
  db: CuedDatabase,
  attachment: MessageAttachmentRow,
  source: AttachmentSource,
): Promise<void> {
  const extracted = await extractText(source);
  if (!extracted) return;
  db.upsertAttachmentContent({
    ...extracted,
    attachmentId: attachment.id,
    mimeType: source.mimeType,
    extractedAt: extracted.status === "ready" ? Date.now() : null,
    filename: source.filename,
    title: attachment.title,
  });
}
