import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ensureDataDirs, statePath } from "../paths.js";
import type { ImageProviderPreference } from "./provider-routing.js";

function databasePath(): string { return join(dirname(statePath()), "image-provider-preferences.sqlite"); }

const provider = z.enum(["pinterest", "ddgs", "duitang"]);
const schema = z.strictObject({ provider: provider.optional(), strict: z.boolean().optional(), excluded: z.array(provider).max(3).optional() });

export function getImageProviderPreference(senderScope: string): ImageProviderPreference | undefined {
  const filename = databasePath();
  if (!existsSync(filename)) return;
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const row = db.prepare("SELECT preference FROM preferences WHERE sender_scope = ?").get(senderScope);
    if (typeof row?.preference === "string") return schema.parse(JSON.parse(row.preference));
  } finally { db.close(); }
}

export function setImageProviderPreference(senderScope: string, preference?: ImageProviderPreference): void {
  ensureDataDirs();
  const db = new DatabaseSync(databasePath());
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS preferences (
      sender_scope TEXT PRIMARY KEY NOT NULL, preference TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT`);
    if (!preference) db.prepare("DELETE FROM preferences WHERE sender_scope = ?").run(senderScope);
    else db.prepare(`INSERT INTO preferences VALUES (?, ?, ?)
      ON CONFLICT(sender_scope) DO UPDATE SET preference = excluded.preference, updated_at = excluded.updated_at`
    ).run(senderScope, JSON.stringify(schema.parse(preference)), new Date().toISOString());
  } finally { db.close(); }
}
