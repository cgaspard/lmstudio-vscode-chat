// The 1.x-shaped types the bridge and webview are written against. The embedded
// OpenCode 2 engine speaks a different vocabulary; src/opencode/translate.ts and
// v2client.ts map it onto these, so the UI keeps one event and message model.

export interface ModelRef {
  providerID: string;
  modelID: string;
}

export interface Session {
  id: string;
  slug?: string;
  projectID?: string;
  directory?: string;
  parentID?: string;
  title: string;
  version?: string;
  time: { created: number; updated: number };
}

/**
 * One model as the engine's catalog describes it (the v2 client maps the
 * embedded engine's model list onto this 1.x shape). Kept loose: a field the
 * engine adds later must never break parsing.
 */
export interface ProviderModelInfo {
  id?: string;
  name?: string;
  family?: string;
  capabilities?: {
    reasoning?: boolean;
    toolcall?: boolean;
    attachment?: boolean;
    temperature?: boolean;
    input?: { text?: boolean; image?: boolean; audio?: boolean; pdf?: boolean; video?: boolean };
    output?: { text?: boolean; image?: boolean; audio?: boolean };
  };
  /** USD per million tokens. */
  cost?: { input?: number; output?: number; cache?: { read?: number; write?: number } };
  limit?: { context?: number; input?: number; output?: number };
  /** Reasoning-effort variants, keyed by the name to send as `PromptBody.variant`. */
  variants?: Record<string, unknown>;
  status?: string;
}

export interface ProviderInfo {
  id: string;
  name: string;
  models: Record<string, ProviderModelInfo>;
}

export interface ProvidersResponse {
  providers: ProviderInfo[];
  default: Record<string, string>;
}

// ---- MCP status ----------------------------------------------------------
// `GET /mcp` returns a map of server name -> live connection state. Observed
// shapes from OpenCode 1.16.x: { status: 'connected' | 'disabled' | 'failed',
// error?: string }. We keep it loose so an added field never breaks parsing.

export type McpServerStatus = 'connected' | 'disabled' | 'failed' | 'pending' | string;

export interface McpServerState {
  status: McpServerStatus;
  error?: string;
  [k: string]: unknown;
}

/** Map of MCP server name -> its current connection state. */
export type McpStatusResponse = Record<string, McpServerState>;

// ---- Skills --------------------------------------------------------------
// `GET /skill` returns the discovered skills. Shape (SkillV2Info): a list of
// { name, description, location, content, slash? }. `location` is an absolute
// SKILL.md path, or "<built-in>" for skills shipped with OpenCode. Skills are
// discovered from disk: <project>/.opencode/skill, <project>/.claude/skills,
// and ~/.claude/skills (Claude Code compatible), plus built-ins.

export interface SkillInfo {
  name: string;
  description: string;
  /** Absolute path to the SKILL.md, or "<built-in>". */
  location: string;
  /** The SKILL.md body (frontmatter stripped). */
  content: string;
  /** Whether the skill is also registered as a slash command. */
  slash?: boolean;
  [k: string]: unknown;
}

export type SkillsResponse = SkillInfo[];

// ---- Commands ------------------------------------------------------------
// `GET /command` returns BOTH user/built-in commands and skills as a unified
// list; the `source` field discriminates ("command" vs "skill"). A command is
// run with `POST /session/{id}/command` { command, arguments?, agent?, model? }.

export interface CommandInfo {
  name: string;
  description?: string;
  /** "command" for slash commands, "skill" for skills surfaced as commands. */
  source?: 'command' | 'skill' | string;
  /** Whether the command runs as a subtask (subagent). */
  subtask?: boolean;
  /** Argument placeholders the template expects (e.g. ["$ARGUMENTS"]). */
  hints?: string[];
  [k: string]: unknown;
}

export type CommandsResponse = CommandInfo[];

// ---- Message parts -------------------------------------------------------

export interface TextPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'text';
  text: string;
  synthetic?: boolean;
  time?: { start: number; end?: number };
}

export interface ReasoningPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'reasoning';
  text: string;
  time?: { start: number; end?: number };
}

export type ToolStatus = 'pending' | 'running' | 'completed' | 'error';

export interface ToolState {
  status: ToolStatus;
  input?: Record<string, unknown>;
  output?: string;
  title?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  time?: { start: number; end?: number };
}

export interface ToolPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'tool';
  callID: string;
  tool: string;
  state: ToolState;
}

export interface FilePart {
  id: string;
  sessionID: string;
  messageID: string;
  type: 'file';
  mime: string;
  filename?: string;
  url: string;
}

export interface StepStartPart {
  id: string;
  type: 'step-start';
  sessionID: string;
  messageID: string;
}

export interface StepFinishPart {
  id: string;
  type: 'step-finish';
  sessionID: string;
  messageID: string;
  reason?: string;
  cost?: number;
  tokens?: TokenUsage;
}

/**
 * Token usage as the engine reports it. `input` leaves out the cached part of
 * the prompt, which comes separately in `cache` (servers that reuse a prompt
 * cache, such as llama.cpp-based ones, report most of the prompt there) (#20).
 */
export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  total?: number;
  cache?: { read?: number; write?: number };
}

export type Part =
  | TextPart
  | ReasoningPart
  | ToolPart
  | FilePart
  | StepStartPart
  | StepFinishPart
  | { id: string; type: string; sessionID: string; messageID: string; [k: string]: unknown };

export interface MessageInfo {
  id: string;
  sessionID: string;
  role: 'user' | 'assistant';
  time: { created: number; completed?: number };
  modelID?: string;
  providerID?: string;
  error?: unknown;
  tokens?: TokenUsage;
  cost?: number;
}

export interface MessageWithParts {
  info: MessageInfo;
  parts: Part[];
}

// ---- Permissions ---------------------------------------------------------

export interface PermissionRequest {
  id: string;
  sessionID: string;
  permission: string;
  patterns?: string[];
  metadata?: Record<string, unknown>;
  always?: string[];
  tool?: { messageID: string; callID: string };
}

export type PermissionResponse = 'once' | 'always' | 'reject';

// ---- Questions (the built-in `question`/ask tool) ------------------------
// Mirrors the server's v2 question API: the model calls the `question` tool,
// the server emits `question.asked` with this shape, and the client replies
// via POST /question/{id}/reply with one answer array per question (each entry
// is the list of chosen option labels), or rejects via /question/{id}/reject.

export interface QuestionOption {
  /** Display text (1-5 words). */
  label: string;
  /** Explanation of the choice. */
  description: string;
}

export interface QuestionInfo {
  /** The complete question text. */
  question: string;
  /** Very short label / chip (max ~30 chars). */
  header: string;
  options: QuestionOption[];
  /** Allow selecting multiple options. */
  multiple?: boolean;
  /** Allow a typed custom answer (default true). */
  custom?: boolean;
}

export interface QuestionRequest {
  id: string;
  sessionID: string;
  questions: QuestionInfo[];
  tool?: { messageID: string; callID: string };
}

/** One answer per question, in order; each is the list of selected labels. */
export type QuestionAnswer = string[];

// ---- Events --------------------------------------------------------------

export interface OpencodeEvent {
  type: string;
  properties: Record<string, unknown>;
}

// Prompt body for POST /session/{id}/prompt_async
export interface FilePartInputSource {
  type: 'file';
  path: string;
  text: { value: string; start: number; end: number };
}

// `GET /agent` — every agent the server knows: built-ins plus anything
// discovered from .opencode/agent/*.md, ~/.config/opencode/agent/, or the
// injected config. `mode` decides the audience: 'primary' (user-pickable),
// 'subagent' (delegation-only, via the task tool), or 'all' (both).
export interface OpencodeAgent {
  name: string;
  description?: string;
  mode?: 'primary' | 'subagent' | 'all' | string;
  /** True for OpenCode's own built-ins. */
  native?: boolean;
  /** Internal agents (title/summary/compaction) — never list these. */
  hidden?: boolean;
  model?: { providerID?: string; modelID?: string } | null;
  tools?: Record<string, boolean>;
  color?: string;
  variant?: string;
  [k: string]: unknown;
}

export type AgentsResponse = OpencodeAgent[];

export interface PromptBody {
  model: ModelRef;
  agent?: string;
  system?: string;
  /**
   * Reasoning-effort variant name, matching a key we declared in the provider
   * config (`off` | `low` | `medium` | `high`). Omit for the model's default.
   * OpenCode resolves it to the variant's provider options — for LM Studio that
   * lands on the wire as `reasoning_effort`. An unrecognized name is ignored
   * silently rather than erroring.
   */
  variant?: string;
  parts: Array<
    | { type: 'text'; text: string }
    | { type: 'file'; mime: string; url: string; filename?: string; source?: FilePartInputSource }
  >;
}
