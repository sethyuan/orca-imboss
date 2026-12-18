import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { dirname } from "path";
import { getTtsCredentialPath } from "../data-dir";

/**
 * Exclusive owner of `~/.imboss/tts.json`: `{ "apiKey": "..." }` (0600).
 *
 * The read-aloud key never goes into `agent/auth.json` (the Pi SDK owns that
 * file and validates it strictly) nor into the settings KV (which is exported to
 * CSV and mirrored in backups as plain rows). Callers only ever receive the
 * masked hint through IPC — the plain key stays inside the main process.
 */

interface TtsCredentialFile {
  apiKey?: unknown;
}

export function readTtsKey(): string | null {
  const value = readCredential()?.apiKey;
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

/** Masked form for the UI; `null` when no key is stored. */
export function ttsKeyHint(): string | null {
  const key = readTtsKey();
  if (key === null) return null;
  return key.length < 4 ? "…" : `…${key.slice(-4)}`;
}

export function writeTtsKey(apiKey: string): void {
  const path = getTtsCredentialPath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ apiKey }, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmp, path);
  if (process.platform !== "win32") {
    try {
      chmodSync(path, 0o600);
    } catch {
      // Best-effort hardening only.
    }
  }
}

export function clearTtsKey(): void {
  const path = getTtsCredentialPath();
  try {
    if (existsSync(path)) rmSync(path, { force: true });
  } catch {
    // A file that cannot be removed is reported by the next read failing; no
    // throw here so clearing a key never breaks the settings page.
  }
}

function readCredential(): TtsCredentialFile | null {
  const path = getTtsCredentialPath();
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed as TtsCredentialFile;
  } catch {
    return null;
  }
}
