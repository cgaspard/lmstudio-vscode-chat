// The parts of the engine config that never depend on settings or on what LM
// Studio has installed. serverManager adds the provider, permissions, agents
// and MCP servers. Kept free of vscode imports so the engine QA suite
// (test/engine) runs the built engine with exactly this config.

export const ENGINE_CONFIG_DEFAULTS = {
  // OpenCode 2 ships its todo tool behind a flag; the panel's live todo list
  // renders from it.
  experimental: { todo: true },
  // Automations (2.4) let the agent schedule prompts, scripts and shell
  // commands to run later, on a cron, or on MCP events. The panel has no UI to
  // list, pause or delete them, so nothing would show the user what is
  // scheduled, and a small local model gains tools it rarely needs.
  automations: false,
} as const;
