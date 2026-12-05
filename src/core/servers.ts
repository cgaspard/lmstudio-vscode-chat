/**
 * Pure helpers for server API-key edits.
 *
 * A server's API key lives in VS Code SecretStorage (never in globalState,
 * never sent to the webview). The webview expresses an edit as:
 *   - undefined  → keep whatever key is stored (field left untouched)
 *   - null       → remove the stored key ("Remove key" checked)
 *   - string     → replace the stored key (whitespace-only counts as keep,
 *                  so an accidental space can't wipe a key)
 * This module normalizes that tri-state into an explicit action so the
 * vscode-bound registry stays a thin shell around it.
 */

export type ApiKeyEdit = string | null | undefined;

export type ApiKeyAction = { kind: 'keep' } | { kind: 'remove' } | { kind: 'set'; value: string };

export function resolveApiKeyEdit(edit: ApiKeyEdit): ApiKeyAction {
  if (edit === null) {
    return { kind: 'remove' };
  }
  const value = (edit ?? '').trim();
  if (!value) {
    return { kind: 'keep' };
  }
  return { kind: 'set', value };
}

/** Normalize the add-form value: a blank/whitespace key means "no key". */
export function normalizeNewApiKey(apiKey: string | undefined): string | undefined {
  const value = (apiKey ?? '').trim();
  return value || undefined;
}

/**
 * The `lmStudioBaseUrl` setting seeds the first saved server. When the setting
 * later changes (#9: a LAN server moved to a new IP), the servers that still
 * carry the setting's previous URL follow it; servers the user added or edited
 * by hand keep their own URL. Returns the same array when nothing matched.
 * Both URLs must already be normalized.
 */
export function retargetSettingUrl<T extends { url: string }>(servers: T[], prev: string, next: string): T[] {
  if (!prev || prev === next || !servers.some((s) => s.url === prev)) {
    return servers;
  }
  return servers.map((s) => (s.url === prev ? { ...s, url: next } : s));
}
