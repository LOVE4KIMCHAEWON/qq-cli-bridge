import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataRoot } from "../paths.js";

const SHA256_HEX = /^[a-f0-9]{64}$/u;

export function hashImageBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function databasePath(): string {
  return path.join(dataRoot(), "state", "image-blacklist.sqlite");
}

export function isImageBlacklisted(contentSha256: string): boolean {
  const filename = databasePath();
  try {
    fs.statSync(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    return !!db.prepare("SELECT 1 FROM image_blacklist WHERE content_sha256 = ?").get(contentSha256);
  } finally {
    db.close();
  }
}

export function blacklistImage(input: {
  contentSha256: string;
  blockedByUserId?: string;
  sourceConversationId?: string;
  reason?: string;
  sampleCandidateId?: string;
  sampleTitle?: string;
}): "added" | "already-blocked" {
  if (!SHA256_HEX.test(input.contentSha256)) throw new Error("Invalid image content SHA-256");
  const filename = databasePath();
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  try {
    db.exec(`
      PRAGMA busy_timeout = 2000;
      CREATE TABLE IF NOT EXISTS image_blacklist (
        content_sha256 TEXT PRIMARY KEY NOT NULL
          CHECK (length(content_sha256) = 64 AND content_sha256 NOT GLOB '*[^a-f0-9]*'),
        created_at TEXT NOT NULL,
        blocked_by_user_id TEXT,
        source_conversation_id TEXT,
        reason TEXT,
        sample_candidate_id TEXT,
        sample_title TEXT
      ) STRICT;
    `);
    const result = db.prepare(`
      INSERT INTO image_blacklist (
        content_sha256, created_at, blocked_by_user_id, source_conversation_id, reason, sample_candidate_id, sample_title
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(content_sha256) DO NOTHING
    `).run(
      input.contentSha256,
      new Date().toISOString(),
      input.blockedByUserId ?? null,
      input.sourceConversationId ?? null,
      input.reason?.slice(0, 300) ?? null,
      input.sampleCandidateId ?? null,
      input.sampleTitle?.slice(0, 120) ?? null,
    );
    return result.changes === 1 ? "added" : "already-blocked";
  } finally {
    db.close();
  }
}
