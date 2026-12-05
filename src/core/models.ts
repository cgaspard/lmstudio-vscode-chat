/**
 * Model-selection logic, extracted so reconnect/init paths pick a sensible
 * model deterministically and it can be unit-tested without vscode.
 */

export interface SelectableModel {
  id: string;
  loaded?: boolean;
}

/**
 * Pick the model to use: the first preference that exists, else a currently
 * loaded model, else the first available. Returns undefined when there are no
 * models. Empty / null preferences are skipped so callers can pass
 * `[defaultModel, stored, current]` without pre-filtering.
 */
export function pickModel<T extends SelectableModel>(
  preferences: Array<string | null | undefined>,
  models: T[],
): string | undefined {
  for (const pref of preferences) {
    if (pref && models.some((m) => m.id === pref)) {
      return pref;
    }
  }
  const loaded = models.find((m) => m.loaded);
  return loaded?.id ?? models[0]?.id;
}

export interface NamedModel {
  id: string;
  name: string;
  publisher?: string;
}

/**
 * When several models share a display `name`, return a short tag that tells a
 * given model apart from its namesakes; null when the name is already unique.
 *
 * Prefers the publisher (e.g. "unsloth" vs "lmstudio-community"). If the
 * namesakes also share a publisher (e.g. a bare id and a publisher-prefixed id
 * of the same model), falls back to the full id, which is always unique.
 */
export function modelDisambiguator(model: NamedModel, all: NamedModel[]): string | null {
  const sameName = all.filter((m) => m.name === model.name);
  if (sameName.length <= 1) {
    return null;
  }
  const samePublisher = sameName.filter(
    (m) => (m.publisher ?? '') === (model.publisher ?? ''),
  ).length;
  return samePublisher > 1 ? model.id : (model.publisher ?? model.id);
}

/** Identity line for a model row: "publisher · format · quant" (present fields only). */
export function modelIdentity(parts: {
  publisher?: string;
  format?: string;
  quantization?: string;
}): string {
  return [parts.publisher, parts.format, parts.quantization].filter(Boolean).join(' · ');
}

/** The context windows an OpenAI-compatible server reports for one model. */
export interface ServedWindow {
  /** The window the server runs the model with (it is loaded). */
  loaded?: number;
  /** The model's own maximum, when the server says so. */
  max?: number;
}

const positive = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

/**
 * Read the context window from a `/v1/models` entry of a server that is not LM
 * Studio. The OpenAI shape has no such field, so each server family adds its
 * own: llama.cpp-style servers (Strata, llama-server) `meta.n_ctx` for the
 * running window and `meta.n_ctx_train` for the model's maximum; vLLM
 * `max_model_len`; others `context_length` / `max_context_length` /
 * `context_window`. `props` is llama.cpp's `/props`, whose
 * `default_generation_settings.n_ctx` is the running window of a single-model
 * server. Without any of these the panel falls back to the configured minimum
 * (#20: a 65K Strata window showed as 32K).
 */
export function servedWindow(entry: any, props?: any): ServedWindow {
  const meta = entry?.meta ?? {};
  const loaded =
    positive(meta.n_ctx) ??
    positive(entry?.max_model_len) ??
    positive(entry?.loaded_context_length) ??
    positive(entry?.context_length) ??
    positive(entry?.context_window) ??
    positive(props?.default_generation_settings?.n_ctx) ??
    positive(props?.n_ctx);
  const max = positive(entry?.max_context_length) ?? positive(meta.n_ctx_train) ?? loaded;
  return { ...(loaded ? { loaded } : {}), ...(max ? { max: Math.max(max, loaded ?? 0) } : {}) };
}
