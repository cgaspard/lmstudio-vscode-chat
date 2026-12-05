// The engine QA suite runs outside VS Code. The modules it loads (logger,
// embedded host, v2 client, server manager) touch `vscode` only for the output
// channel, the workspace folder and settings; this stub answers every setting
// with its default and reports no open folder.
export const window = {};
export const workspace = {
  workspaceFolders: undefined,
  getConfiguration: () => ({ get: <T>(_key: string, def?: T) => def, inspect: () => undefined }),
};
export default { window, workspace };
