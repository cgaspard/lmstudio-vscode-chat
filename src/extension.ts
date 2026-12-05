import * as vscode from 'vscode';
import { getConfig } from './config';
import { ServerRegistry } from './connection';
import { LMStudioClient } from './lmstudio/client';
import { initLogger, log, showLogs } from './logger';
import { OpencodeServerManager } from './opencode/serverManager';
import { BridgeDeps } from './panel/bridge';
import { attachTestWebview, registerTestCommands } from './test-integration/testHook';
import { ChatViewProvider, openChatPanel } from './panel/chatViewProvider';

// Injected by esbuild `define`: true in test builds, false (dead-code-stripped)
// in production.
declare const __TEST__: boolean;

let server: OpencodeServerManager | undefined;

export function activate(context: vscode.ExtensionContext): void {
  initLogger(context);
  log('activating LM Studio Code');

  const cfg = getConfig();
  const servers = new ServerRegistry(context, cfg.lmStudioBaseUrl);
  const lmStudio = new LMStudioClient(servers.active().url);
  // The setting seeds the server list; keep the seeded server following it (#9).
  const followSettingUrl = async (): Promise<boolean> => {
    const moved = await servers.syncSettingUrl(getConfig().lmStudioBaseUrl, settingUrlIsExplicit());
    if (moved) {
      const active = servers.active();
      log(`lmStudioBaseUrl changed; saved server "${active.name}" now at ${active.url}`);
      lmStudio.setApiKey(await servers.apiKeyFor(active.id));
      lmStudio.setBaseUrl(active.url);
    }
    return moved;
  };
  void followSettingUrl();
  // Hydrate the active server's key early (SecretStorage is async, activate is
  // not). Consumers that spawn OpenCode re-resolve it themselves; this only
  // narrows the window where the shared client is keyless.
  void servers.apiKeyFor(servers.active().id).then((key) => lmStudio.setApiKey(key));
  // The embedded engine ships under the extension dir (opencode-sdk/); its
  // on-disk state is sandboxed under globalStorage so it never collides with a
  // user's own OpenCode install. The path is the one the 1.x server used, so
  // chat history carries over.
  const dataDir = vscode.Uri.joinPath(context.globalStorageUri, 'opencode').fsPath;
  server = new OpencodeServerManager(cfg, lmStudio, context.extensionPath, dataDir);

  const deps: BridgeDeps = { context, server, lmStudio, servers };

  // The `secondarySidebar` viewsContainers slot needs VS Code >= 1.106. On
  // older builds, flip this context key so the activitybar fallback shows
  // instead (same approach the Claude Code / Codex extensions use).
  const [major, minor] = vscode.version.split('.').map((n) => Number(n));
  const supportsSecondarySidebar = major > 1 || (major === 1 && minor >= 106);
  if (!supportsSecondarySidebar) {
    void vscode.commands.executeCommand(
      'setContext',
      'lmstudioCode:doesNotSupportSecondarySidebar',
      true,
    );
  }

  // Register a provider for both the activitybar fallback view and the
  // secondary-sidebar view; only one is active at a time via `when` clauses.
  const providerPrimary = new ChatViewProvider(context.extensionUri, deps);
  const providerSecondary = new ChatViewProvider(context.extensionUri, deps);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('lmstudioCode.chat', providerPrimary, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerWebviewViewProvider('lmstudioCode.chatSecondary', providerSecondary, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );
  const provider = { newChat: () => { providerPrimary.newChat(); providerSecondary.newChat(); }, showHistory: () => { providerPrimary.showHistory(); providerSecondary.showHistory(); } };

  context.subscriptions.push(
    vscode.commands.registerCommand('lmstudioCode.newChat', () => provider.newChat()),
    vscode.commands.registerCommand('lmstudioCode.history', () => provider.showHistory()),
    vscode.commands.registerCommand('lmstudioCode.focus', () =>
      vscode.commands.executeCommand('lmstudioCode.chat.focus'),
    ),
    vscode.commands.registerCommand('lmstudioCode.openInTab', () =>
      openChatPanel(context.extensionUri, deps),
    ),
    vscode.commands.registerCommand('lmstudioCode.showLogs', () => showLogs()),
    vscode.commands.registerCommand('lmstudioCode.restartServer', async () => {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Restarting OpenCode server…' },
        async () => {
          try {
            // Mirror doInit: the provider config is baked at spawn from the
            // shared client, which may not have been hydrated yet if no panel
            // has connected — resolve the active server's url+key first.
            const active = servers.active();
            const apiKey = await servers.apiKeyFor(active.id);
            lmStudio.setBaseUrl(active.url);
            lmStudio.setApiKey(apiKey);
            await server!.restart();
            vscode.window.showInformationMessage('LM Studio Code: OpenCode server restarted.');
          } catch (err) {
            vscode.window.showErrorMessage(
              `LM Studio Code: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
      );
    }),
  );

  // Restart the server if relevant settings change.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('lmstudioCode.lmStudioBaseUrl')) {
        // Move the saved server first, so the respawn bakes in the new URL.
        log('lmStudioBaseUrl changed; restarting server on next use');
        void followSettingUrl().finally(() => server?.dispose());
        return;
      }
      if (
        // MCP servers are baked into the engine's config when it starts, so a
        // change to ours — or VS Code's shared `mcp` setting — needs a restart
        // to take effect. (On-disk .mcp.json / .vscode/mcp.json edits are picked
        // up by the "Restart OpenCode Server" command.)
        e.affectsConfiguration('lmstudioCode.mcpServers') ||
        e.affectsConfiguration('mcp') ||
        // The permission ruleset is baked into the engine's config at start.
        e.affectsConfiguration('lmstudioCode.permissionMode')
      ) {
        log('relevant configuration changed; restarting server on next use');
        server?.dispose();
      }
    }),
  );

  // Integration-test seam (stripped from production builds via __TEST__).
  // Opens a chat panel on demand and exposes it to the test commands so the
  // suite can drive + inspect the live webview.
  if (__TEST__) {
    registerTestCommands(context);
    context.subscriptions.push(
      vscode.commands.registerCommand('lmstudioCode._test.openPanel', () => {
        const panel = openChatPanel(context.extensionUri, deps);
        attachTestWebview(panel.webview);
      }),
      // Point the extension at a test-controlled server (the e2e polling suite
      // runs a fake LM Studio in-process). Returns what restoreServer needs to
      // undo the registry mutation so state never leaks across runs.
      vscode.commands.registerCommand('lmstudioCode._test.useServer', async (url: string) => {
        const prevActiveId = deps.servers.active().id;
        const added = await deps.servers.add('E2E Fake', url);
        await deps.servers.setActive(added.id);
        return { id: added.id, prevActiveId };
      }),
      vscode.commands.registerCommand(
        'lmstudioCode._test.restoreServer',
        async (state: { id: string; prevActiveId: string }) => {
          await deps.servers.setActive(state.prevActiveId);
          await deps.servers.remove(state.id);
        },
      ),
    );
  }
}

export function deactivate(): void {
  server?.dispose();
}

/** Whether the user set `lmStudioBaseUrl` anywhere, rather than leaving the default. */
function settingUrlIsExplicit(): boolean {
  const i = vscode.workspace.getConfiguration('lmstudioCode').inspect<string>('lmStudioBaseUrl');
  return i?.globalValue !== undefined || i?.workspaceValue !== undefined || i?.workspaceFolderValue !== undefined;
}
