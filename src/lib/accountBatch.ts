import fs from 'node:fs';
import path from 'node:path';
import { dataPath } from './dataDir';
import { findSessionByCookies, getSavedSessions, saveSessionProfile } from './museService';

// Batch account importer for `.txt` files placed under `<dataDir>/batches/`.
// Accepts either:
//   - Pipe-delimited lines: `email|password|invite_code|cookie` (or any line
//     where the last pipe-delimited segment contains `hatch_sess=`)
//   - Raw cookie lines: `hatch_sess=...; datr=...`

export interface ParsedAccountLine {
  name: string | null;
  cookies: string;
}

/** Pure parser — splits text into deduplicated `{ name, cookies }` entries. */
export function parseAccountBatchText(input: string): ParsedAccountLine[] {
  const seen = new Set<string>();
  const out: ParsedAccountLine[] = [];

  for (const rawLine of String(input || '').split(/\r?\n+/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    let name: string | null = null;
    let cookies = line;

    if (line.includes('|')) {
      const parts = line.split('|').map((p) => p.trim());
      // Find the segment that looks like a cookie header (contains `hatch_sess=` or `; ` + `=`).
      const cookieIdx = parts.findIndex((p) => /hatch_sess=/.test(p));
      if (cookieIdx >= 0) {
        cookies = parts.slice(cookieIdx).join('|').trim();
        const candidateName = parts[0];
        if (candidateName && cookieIdx > 0 && !candidateName.includes('=')) {
          name = candidateName;
        }
      } else {
        continue;
      }
    }

    if (!cookies.includes('=')) continue;
    const m = cookies.match(/hatch_sess=([^;]+)/);
    const dedupeKey = m ? m[1].trim() : cookies;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ name, cookies });
  }

  return out;
}

export function batchesDir(): string {
  return dataPath('batches');
}

export interface BatchSyncResult {
  dir: string;
  files: string[];
  imported: number;
  updated: number;
  skipped: number;
  ids: string[];
}

/** Scan all `.txt` files in `<dataDir>/batches/` and import/refresh accounts. */
export function syncAccountBatches(): BatchSyncResult {
  const dir = batchesDir();
  fs.mkdirSync(dir, { recursive: true });

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.txt'))
    .sort();

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const ids: string[] = [];

  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    const entries = parseAccountBatchText(text);
    for (const entry of entries) {
      const existingByCookie = findSessionByCookies(entry.cookies);
      if (existingByCookie) {
        // Rename generic "Tài khoản N" to the email if we now have it.
        if (entry.name && existingByCookie.name !== entry.name && /^Tài khoản \d+$/.test(existingByCookie.name)) {
          saveSessionProfile({ id: existingByCookie.id, name: entry.name, cookies: entry.cookies });
          updated++;
        } else {
          skipped++;
        }
        continue;
      }

      const existingByName = entry.name
        ? getSavedSessions().find((s) => s.name.toLowerCase() === entry.name!.toLowerCase())
        : undefined;

      if (existingByName) {
        const saved = saveSessionProfile({ id: existingByName.id, name: existingByName.name, cookies: entry.cookies });
        ids.push(saved.id);
        updated++;
      } else {
        const saved = saveSessionProfile({
          name: entry.name || `Tài khoản ${getSavedSessions().length + 1}`,
          cookies: entry.cookies,
        });
        ids.push(saved.id);
        imported++;
      }
    }
  }

  return { dir, files, imported, updated, skipped, ids };
}
