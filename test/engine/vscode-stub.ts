// The engine QA suite runs outside VS Code. The modules it loads (logger,
// embedded host, v2 client) only touch `vscode` for the output channel, which
// stays unset here; this stub satisfies the import.
export const window = {};
export const workspace = {};
export default { window, workspace };
