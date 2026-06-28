import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import type { StateAdapter } from '../../core/src/adapter.js';
import { AgentStateStore } from '../../server/src/agentStateStore.js';
import type {
  LoadedAssets,
  LoadedCharacterSprites,
  LoadedPetSprites,
} from '../../server/src/assetLoader.js';
import {
  loadCharacterSprites,
  loadDefaultLayout,
  loadExternalCharacterSprites,
  loadExternalPetSprites,
  loadFloorTiles,
  loadFurnitureAssets,
  loadPetSprites,
  loadWallTiles,
  mergeCharacterSprites,
  mergeLoadedAssets,
  mergePetSprites,
  sendAssetsToWebview,
  sendCharacterSpritesToWebview,
  sendFloorTilesToWebview,
  sendPetSpritesToWebview,
  sendWallTilesToWebview,
} from '../../server/src/assetLoader.js';
import {
  configureOpenRouterInternalModelDefaults,
  readConfig,
  writeConfig,
} from '../../server/src/configPersistence.js';
import { loadDotEnv } from '../../server/src/envLoader.js';
import {
  INTERNAL_READING_TOOLS,
  INTERNAL_SUBAGENT_TOOLS,
  InternalAgentEngine,
} from '../../server/src/internal/agentEngine.js';
import type { LayoutWatcher } from '../../server/src/layoutPersistence.js';
import {
  readLayoutFromFile,
  watchLayoutFile,
  writeLayoutToFile,
} from '../../server/src/layoutPersistence.js';
import { PixelAgentsServer } from '../../server/src/server.js';
import {
  sendCurrentAgentStatuses,
  sendExistingAgents,
  sendLayout,
} from './agentManager.js';
import {
  CONFIG_KEY_AUTO_SPAWN_AGENT,
  GLOBAL_KEY_ALWAYS_SHOW_LABELS,
  GLOBAL_KEY_HOOKS_ENABLED,
  GLOBAL_KEY_HOOKS_INFO_SHOWN,
  GLOBAL_KEY_LAST_SEEN_VERSION,
  GLOBAL_KEY_SOUND_ENABLED,
  GLOBAL_KEY_WATCH_ALL_SESSIONS,
  LAYOUT_FILE_DIR,
  LAYOUT_REVISION_KEY,
} from './constants.js';

/** Cap on the pending-broadcast queue. If we exceed this, something has gone
 *  wrong (webviewReady never arriving) — log and drop the oldest. */
const MAX_PENDING_BROADCASTS = 1_000;

export class PixelAgentsViewProvider implements vscode.WebviewViewProvider {
  store = new AgentStateStore();
  webviewView: vscode.WebviewView | undefined;

  // Webview iframe takes ~hundreds of ms to load the React app and attach
  // message handlers. Broadcasts that fire in this window are otherwise lost
  // (webview.postMessage delivers to a window without an active listener).
  // Buffer them here and flush on `webviewReady`. Without this, on slow CI
  // runners agent events that arrive during iframe init
  // start writing within ~3 s of agent spawn) silently never reach the UI.
  private isWebviewReady = false;
  private pendingBroadcasts: Array<Record<string, unknown>> = [];

  private internalEngine: InternalAgentEngine;
  private agentTerminal: OpenRouterAgentTerminal | null = null;
  private agentTerminalHandle: vscode.Terminal | null = null;

  // Bundled default layout (loaded from assets/default-layout.json)
  defaultLayout: Record<string, unknown> | null = null;

  // Root path of bundled assets (set once on first load)
  private assetsRoot: string | null = null;

  // Cross-window layout sync
  layoutWatcher: LayoutWatcher | null = null;

  // Pixel Agents Server (hook event reception)
  private pixelAgentsServer: PixelAgentsServer | null = null;
  private adapter: StateAdapter;

  // Auto-spawn guard: ensures the startup spawn fires at most once per VS Code
  // session, even though webviewReady fires on every panel focus.
  private autoSpawnAttempted = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    adapter: StateAdapter,
  ) {
    loadDotEnv(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir());
    configureOpenRouterInternalModelDefaults();

    this.adapter = adapter;
    this.store.setAdapter(this.adapter);
    this.store.on('agentAdded', (id, agent) => {
      this.sendOrBuffer({
        type: 'agentCreated',
        id,
        folderName: agent.folderName,
        isExternal: agent.isExternal || undefined,
        isTeammate: agent.leadAgentId !== undefined || undefined,
        teammateName: agent.agentName,
        parentAgentId: agent.leadAgentId,
        teamName: agent.teamName,
        hooksOnly: agent.hooksOnly || undefined,
      });
    });
    this.store.on('agentRemoved', (id) => {
      this.sendOrBuffer({ type: 'agentClosed', id });
    });
    this.store.on('broadcast', (message) => {
      this.sendOrBuffer(message);
    });

    this.internalEngine = new InternalAgentEngine(this.store, {
      projectDir: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir(),
      onConsoleLine: (line) => {
        this.agentTerminal?.write(line);
        console.log(`[Pixel Agents] ${line.trimEnd()}`);
      },
    });

    this.initServer();
  }

  private get extensionUri(): vscode.Uri {
    return this.context.extensionUri;
  }

  private get webview(): vscode.Webview | undefined {
    return this.webviewView?.webview;
  }

  private ensureAgentTerminal(show = true): OpenRouterAgentTerminal {
    if (!this.agentTerminal || !this.agentTerminalHandle) {
      this.agentTerminal = new OpenRouterAgentTerminal(this.internalEngine, () => {
        this.agentTerminal = null;
        this.agentTerminalHandle = null;
      });
      this.agentTerminalHandle = vscode.window.createTerminal({
        name: 'OpenRouter Agents',
        pty: this.agentTerminal,
      });
    }
    if (show) this.agentTerminalHandle.show();
    return this.agentTerminal;
  }

  /** Post a message to the webview, or buffer it if the iframe isn't ready
   *  yet. Drops silently when no view exists at all (matches prior behavior).
   *  Flushed by the `webviewReady` handler in resolveWebviewView. */
  private sendOrBuffer(message: Record<string, unknown>): void {
    const wv = this.webview;
    if (!wv) return;
    if (this.isWebviewReady) {
      wv.postMessage(message);
      return;
    }
    if (this.pendingBroadcasts.length >= MAX_PENDING_BROADCASTS) {
      console.warn(
        `[Pixel Agents] Webview buffer overflow (${MAX_PENDING_BROADCASTS}). webviewReady never arrived — dropping oldest message.`,
      );
      this.pendingBroadcasts.shift();
    }
    this.pendingBroadcasts.push(message);
  }

  private initServer(): void {
    this.pixelAgentsServer = new PixelAgentsServer();

    this.pixelAgentsServer
      .start({ store: this.store, embedded: true })
      .then((config) => {
        console.log(`[Pixel Agents] Server: ready on port ${config.port}`);
      })
      .catch((e) => {
        console.error(`[Pixel Agents] Failed to start server: ${e}`);
      });
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.webviewView = webviewView;
    // Fresh iframe; any prior buffer is for the destroyed iframe and obsolete
    // (the `webviewReady` handler resends current state via sendCurrentAgentStatuses
    // + asset loaders).
    this.isWebviewReady = false;
    this.pendingBroadcasts = [];
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = getWebviewContent(webviewView.webview, this.extensionUri);

    webviewView.webview.onDidReceiveMessage(async (message) => {
      if (message.type === 'launchAgent') {
        this.ensureAgentTerminal();
        this.internalEngine.createDefaultTeam(message.folderPath as string | undefined);
      } else if (message.type === 'sendAgentMessage') {
        if (
          typeof message.id === 'number' &&
          typeof message.content === 'string' &&
          message.content.trim()
        ) {
          void this.internalEngine.sendMessage(message.id, message.content);
        }
      } else if (message.type === 'focusAgent') {
        const agent = this.store.get(message.id);
        if (agent) {
          if (agent.providerId === 'internal') {
            this.ensureAgentTerminal();
            const prompt = await vscode.window.showInputBox({
              prompt: `Message agent-${agent.id}`,
              placeHolder: 'Ask this OpenRouter agent to do something...',
              ignoreFocusOut: true,
            });
            if (prompt?.trim()) {
              void this.internalEngine.sendMessage(agent.id, prompt.trim());
            }
          } else if (agent.terminalRef) {
            agent.terminalRef.show();
          } else if (agent.leadAgentId !== undefined) {
            // Teammate (tmux): focus the lead's terminal instead
            const lead = this.store.get(agent.leadAgentId);
            if (lead?.terminalRef) {
              lead.terminalRef.show();
            }
          }
        }
      } else if (message.type === 'closeAgent') {
        const agent = this.store.get(message.id);
        if (agent) {
          if (agent.providerId === 'internal') {
            this.internalEngine.stopAgent(message.id);
          } else if (agent.terminalRef) {
            agent.terminalRef.dispose();
          } else {
            this.store.delete(message.id);
            this.store.persist();
          }
        }
      } else if (message.type === 'saveAgentSeats') {
        // Store seat assignments in a separate key (never touched by persistAgents)
        console.log(`[Pixel Agents] State: saveAgentSeats:`, JSON.stringify(message.seats));
        this.adapter.saveSeats(message.seats);
      } else if (message.type === 'saveLayout') {
        this.layoutWatcher?.markOwnWrite();
        writeLayoutToFile(message.layout as Record<string, unknown>);
      } else if (message.type === 'setSoundEnabled') {
        this.adapter.setSetting(GLOBAL_KEY_SOUND_ENABLED, message.enabled);
      } else if (message.type === 'setLastSeenVersion') {
        this.adapter.setSetting(GLOBAL_KEY_LAST_SEEN_VERSION, message.version as string);
      } else if (message.type === 'setAlwaysShowLabels') {
        this.adapter.setSetting(GLOBAL_KEY_ALWAYS_SHOW_LABELS, message.enabled);
      } else if (message.type === 'setHooksEnabled') {
        const enabled = message.enabled as boolean;
        this.adapter.setSetting(GLOBAL_KEY_HOOKS_ENABLED, enabled);
        console.log(`[Pixel Agents] Hook setting ignored; OpenRouter terminal agents are active (${enabled})`);
      } else if (message.type === 'setHooksInfoShown') {
        this.adapter.setSetting(GLOBAL_KEY_HOOKS_INFO_SHOWN, true);
      } else if (message.type === 'setWatchAllSessions') {
        const enabled = message.enabled as boolean;
        this.adapter.setSetting(GLOBAL_KEY_WATCH_ALL_SESSIONS, enabled);
      } else if (message.type === 'webviewReady') {
        // Flush any messages buffered while the iframe was loading. Mark
        // ready BEFORE flush so re-entrant broadcasts (triggered by handlers
        // below) go directly. Order is preserved: buffered first, new second.
        this.isWebviewReady = true;
        const buffered = this.pendingBroadcasts;
        this.pendingBroadcasts = [];
        for (const msg of buffered) {
          this.webview?.postMessage(msg);
        }
        // Provider capabilities: tool taxonomy for webview animation + subagent rendering.
        // Sent once before agent messages so characters render with correct animations
        // from the first frame.
        this.webview?.postMessage({
          type: 'providerCapabilities',
          readingTools: [...INTERNAL_READING_TOOLS],
          subagentToolNames: [...INTERNAL_SUBAGENT_TOOLS],
        });

        // Auto-spawn: launch a five-agent OpenRouter team on first webviewReady if the setting is
        // enabled and no agents are currently running.
        if (
          !this.autoSpawnAttempted &&
          vscode.workspace.getConfiguration().get<boolean>(CONFIG_KEY_AUTO_SPAWN_AGENT, false) &&
          this.store.size === 0
        ) {
          this.autoSpawnAttempted = true;
          console.log('[Pixel Agents] Auto-spawning agent on startup');
          this.ensureAgentTerminal(false);
          this.internalEngine.createDefaultTeam();
        } else {
          // Mark as attempted even when skipping, so subsequent panel focuses
          // (which retrigger webviewReady) never auto-spawn unexpectedly.
          this.autoSpawnAttempted = true;
        }

        // Send persisted settings to webview
        const soundEnabled = this.adapter.getSetting<boolean>(GLOBAL_KEY_SOUND_ENABLED, true);
        const lastSeenVersion = this.adapter.getSetting<string>(GLOBAL_KEY_LAST_SEEN_VERSION, '');
        const extensionVersion =
          (this.context.extension.packageJSON as { version?: string }).version ?? '';
        const watchAllSessions = this.adapter.getSetting<boolean>(
          GLOBAL_KEY_WATCH_ALL_SESSIONS,
          false,
        );
        const alwaysShowLabels = this.adapter.getSetting<boolean>(
          GLOBAL_KEY_ALWAYS_SHOW_LABELS,
          false,
        );
        const hooksEnabled = false;
        const hooksInfoShown = this.adapter.getSetting<boolean>(GLOBAL_KEY_HOOKS_INFO_SHOWN, false);
        const config = readConfig();
        this.webview?.postMessage({
          type: 'settingsLoaded',
          soundEnabled,
          lastSeenVersion,
          extensionVersion,
          watchAllSessions,
          alwaysShowLabels,
          hooksEnabled,
          hooksInfoShown,
          externalAssetDirectories: config.externalAssetDirectories,
        });

        // Send workspace folders to webview (only when multi-root)
        const wsFolders = vscode.workspace.workspaceFolders;
        if (wsFolders && wsFolders.length > 1) {
          this.webview?.postMessage({
            type: 'workspaceFolders',
            folders: wsFolders.map((f) => ({ name: f.name, path: f.uri.fsPath })),
          });
        }

        const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        console.log(`[Pixel Agents] Debug: Platform: ${process.platform}, arch: ${process.arch}`);
        console.log('[Extension] workspaceRoot:', workspaceRoot);

        // Load furniture assets BEFORE sending layout
        (async () => {
          try {
            console.log('[Extension] Loading furniture assets...');
            const extensionPath = this.extensionUri.fsPath;
            console.log('[Extension] extensionPath:', extensionPath);

            // Check bundled location first: extensionPath/dist/assets/
            const bundledAssetsDir = path.join(extensionPath, 'dist', 'assets');
            let assetsRoot: string | null = null;
            if (fs.existsSync(bundledAssetsDir)) {
              console.log('[Extension] Found bundled assets at dist/');
              assetsRoot = path.join(extensionPath, 'dist');
            } else if (workspaceRoot) {
              // Fall back to workspace root (development or external assets)
              console.log('[Extension] Trying workspace for assets...');
              assetsRoot = workspaceRoot;
            }

            if (!assetsRoot) {
              console.log('[Extension] ⚠️  No assets directory found');
              if (this.webview) {
                sendLayout(this.webview, this.defaultLayout);
                // Send agent statuses AFTER layoutLoaded so characters exist when messages arrive
                sendCurrentAgentStatuses(this.store, this.webview);
                this.startLayoutWatcher();
              }
              return;
            }

            console.log('[Extension] Using assetsRoot:', assetsRoot);
            this.assetsRoot = assetsRoot;

            // Load bundled default layout
            this.defaultLayout = loadDefaultLayout(assetsRoot);

            // Load character sprites (bundled + external)
            const charSprites = await this.loadAllCharacterSprites();
            if (charSprites && this.webview) {
              console.log(
                `[Extension] ${charSprites.characters.length} character sprites loaded, sending to webview`,
              );
              sendCharacterSpritesToWebview(this.webview, charSprites);
            }

            // Load pet sprites (bundled + external)
            const petSprites = await this.loadAllPetSprites();
            if (petSprites && this.webview) {
              console.log(
                `[Extension] ${petSprites.pets.length} pet sprites loaded, sending to webview`,
              );
              sendPetSpritesToWebview(this.webview, petSprites);
            }

            // Load floor tiles
            const floorTiles = await loadFloorTiles(assetsRoot);
            if (floorTiles && this.webview) {
              console.log('[Extension] Floor tiles loaded, sending to webview');
              sendFloorTilesToWebview(this.webview, floorTiles);
            }

            // Load wall tiles
            const wallTiles = await loadWallTiles(assetsRoot);
            if (wallTiles && this.webview) {
              console.log('[Extension] Wall tiles loaded, sending to webview');
              sendWallTilesToWebview(this.webview, wallTiles);
            }

            const assets = await this.loadAllFurnitureAssets();
            if (assets && this.webview) {
              console.log('[Extension] ✅ Assets loaded, sending to webview');
              sendAssetsToWebview(this.webview, assets);
            }
          } catch (err) {
            console.error('[Extension] ❌ Error loading assets:', err);
          }
          // Always send saved layout (or null for default)
          if (this.webview) {
            console.log('[Extension] Sending saved layout');
            sendLayout(this.webview, this.defaultLayout);
            // Send agent statuses AFTER layoutLoaded so characters exist when messages arrive
            sendCurrentAgentStatuses(this.store, this.webview);
            this.startLayoutWatcher();
          }
        })();
        sendExistingAgents(this.store, this.adapter, this.webview);
      } else if (message.type === 'requestDiagnostics') {
        // Send connection diagnostics for all agents to the Debug View
        const diagnostics: Array<Record<string, unknown>> = [];
        for (const [, agent] of this.store) {
          let jsonlExists = false;
          let fileSize = 0;
          try {
            const stat = fs.statSync(agent.jsonlFile);
            jsonlExists = true;
            fileSize = stat.size;
          } catch {
            /* file doesn't exist */
          }
          diagnostics.push({
            id: agent.id,
            projectDir: agent.projectDir,
            projectDirExists: fs.existsSync(agent.projectDir),
            jsonlFile: agent.jsonlFile,
            jsonlExists,
            fileSize,
            fileOffset: agent.fileOffset,
            lastDataAt: agent.lastDataAt,
            linesProcessed: agent.linesProcessed,
          });
        }
        this.webview?.postMessage({ type: 'agentDiagnostics', agents: diagnostics });
      } else if (message.type === 'openSessionsFolder') {
        const sessionsDir = path.join(os.homedir(), LAYOUT_FILE_DIR, 'sessions');
        if (fs.existsSync(sessionsDir)) {
          vscode.env.openExternal(vscode.Uri.file(sessionsDir));
        }
      } else if (message.type === 'exportLayout') {
        const layout = readLayoutFromFile();
        if (!layout) {
          vscode.window.showWarningMessage('Pixel Agents: No saved layout to export.');
          return;
        }
        const uri = await vscode.window.showSaveDialog({
          filters: { 'JSON Files': ['json'] },
          defaultUri: vscode.Uri.file(path.join(os.homedir(), 'pixel-agents-layout.json')),
        });
        if (uri) {
          fs.writeFileSync(uri.fsPath, JSON.stringify(layout, null, 2), 'utf-8');
          vscode.window.showInformationMessage('Pixel Agents: Layout exported successfully.');
        }
      } else if (message.type === 'addExternalAssetDirectory') {
        const uris = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: 'Select Asset Directory',
        });
        if (!uris || uris.length === 0) return;
        const newPath = uris[0].fsPath;
        const cfg = readConfig();
        if (!cfg.externalAssetDirectories.includes(newPath)) {
          cfg.externalAssetDirectories.push(newPath);
          writeConfig(cfg);
        }
        await this.reloadAndSendCharacters();
        await this.reloadAndSendPets();
        await this.reloadAndSendFurniture();
        this.webview?.postMessage({
          type: 'externalAssetDirectoriesUpdated',
          dirs: cfg.externalAssetDirectories,
        });
      } else if (message.type === 'removeExternalAssetDirectory') {
        const cfg = readConfig();
        cfg.externalAssetDirectories = cfg.externalAssetDirectories.filter(
          (d) => d !== (message.path as string),
        );
        writeConfig(cfg);
        await this.reloadAndSendCharacters();
        await this.reloadAndSendPets();
        await this.reloadAndSendFurniture();
        this.webview?.postMessage({
          type: 'externalAssetDirectoriesUpdated',
          dirs: cfg.externalAssetDirectories,
        });
      } else if (message.type === 'importLayout') {
        const uris = await vscode.window.showOpenDialog({
          filters: { 'JSON Files': ['json'] },
          canSelectMany: false,
        });
        if (!uris || uris.length === 0) return;
        try {
          const raw = fs.readFileSync(uris[0].fsPath, 'utf-8');
          const imported = JSON.parse(raw) as Record<string, unknown>;
          if (imported.version !== 1 || !Array.isArray(imported.tiles)) {
            vscode.window.showErrorMessage('Pixel Agents: Invalid layout file.');
            return;
          }
          this.layoutWatcher?.markOwnWrite();
          writeLayoutToFile(imported);
          this.webview?.postMessage({ type: 'layoutLoaded', layout: imported });
          vscode.window.showInformationMessage('Pixel Agents: Layout imported successfully.');
        } catch {
          vscode.window.showErrorMessage('Pixel Agents: Failed to read or parse layout file.');
        }
      }
    });

    vscode.window.onDidChangeActiveTerminal((terminal) => {
      if (!terminal) return;
      for (const [id, agent] of this.store) {
        if (agent.terminalRef && agent.terminalRef === terminal) {
          webviewView.webview.postMessage({ type: 'agentSelected', id });
          break;
        }
      }
    });

    vscode.window.onDidCloseTerminal((closed) => {
      for (const [id, agent] of this.store) {
        if (agent.terminalRef && agent.terminalRef === closed) {
          this.store.delete(id);
          this.store.persist();
        }
      }
    });
  }

  /** Export current saved layout as a versioned default-layout-{N}.json (dev utility) */
  exportDefaultLayout(): void {
    const layout = readLayoutFromFile();
    if (!layout) {
      vscode.window.showWarningMessage('Pixel Agents: No saved layout found.');
      return;
    }
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
      vscode.window.showErrorMessage('Pixel Agents: No workspace folder found.');
      return;
    }
    const assetsDir = path.join(workspaceRoot, 'webview-ui', 'public', 'assets');

    // Find the next revision number
    let maxRevision = 0;
    if (fs.existsSync(assetsDir)) {
      for (const file of fs.readdirSync(assetsDir)) {
        const match = /^default-layout-(\d+)\.json$/.exec(file);
        if (match) {
          maxRevision = Math.max(maxRevision, parseInt(match[1], 10));
        }
      }
    }
    const nextRevision = maxRevision + 1;
    layout[LAYOUT_REVISION_KEY] = nextRevision;

    const targetPath = path.join(assetsDir, `default-layout-${nextRevision}.json`);
    const json = JSON.stringify(layout, null, 2);
    fs.writeFileSync(targetPath, json, 'utf-8');
    vscode.window.showInformationMessage(
      `Pixel Agents: Default layout exported as revision ${nextRevision} to ${targetPath}`,
    );
  }

  private async loadAllFurnitureAssets(): Promise<LoadedAssets | null> {
    if (!this.assetsRoot) return null;
    let assets = await loadFurnitureAssets(this.assetsRoot);
    const config = readConfig();
    for (const extraDir of config.externalAssetDirectories) {
      console.log('[Extension] Loading external assets from:', extraDir);
      const extra = await loadFurnitureAssets(extraDir);
      if (extra) {
        assets = assets ? mergeLoadedAssets(assets, extra) : extra;
      }
    }
    return assets;
  }

  private async loadAllCharacterSprites(): Promise<LoadedCharacterSprites | null> {
    if (!this.assetsRoot) return null;
    let chars = await loadCharacterSprites(this.assetsRoot);
    const config = readConfig();
    for (const extraDir of config.externalAssetDirectories) {
      console.log('[Extension] Loading external character sprites from:', extraDir);
      const extra = await loadExternalCharacterSprites(extraDir);
      if (extra) {
        chars = chars ? mergeCharacterSprites(chars, extra) : extra;
      }
    }
    return chars;
  }

  private async loadAllPetSprites(): Promise<LoadedPetSprites | null> {
    if (!this.assetsRoot) return null;
    let pets = await loadPetSprites(this.assetsRoot);
    const config = readConfig();
    for (const extraDir of config.externalAssetDirectories) {
      console.log('[Extension] Loading external pet sprites from:', extraDir);
      const extra = await loadExternalPetSprites(extraDir);
      if (extra) {
        pets = pets ? mergePetSprites(pets, extra) : extra;
      }
    }
    return pets;
  }

  private async reloadAndSendFurniture(): Promise<void> {
    if (!this.assetsRoot || !this.webview) return;
    try {
      const assets = await this.loadAllFurnitureAssets();
      if (assets) {
        sendAssetsToWebview(this.webview, assets);
      }
    } catch (err) {
      console.error('[Extension] Error reloading furniture assets:', err);
    }
  }

  private async reloadAndSendCharacters(): Promise<void> {
    if (!this.assetsRoot || !this.webview) return;
    try {
      const chars = await this.loadAllCharacterSprites();
      if (chars) {
        sendCharacterSpritesToWebview(this.webview, chars);
      }
    } catch (err) {
      console.error('[Extension] Error reloading character sprites:', err);
    }
  }

  private async reloadAndSendPets(): Promise<void> {
    if (!this.assetsRoot || !this.webview) return;
    try {
      const pets = await this.loadAllPetSprites();
      if (pets) {
        sendPetSpritesToWebview(this.webview, pets);
      }
    } catch (err) {
      console.error('[Extension] Error reloading pet sprites:', err);
    }
  }

  private startLayoutWatcher(): void {
    if (this.layoutWatcher) return;
    this.layoutWatcher = watchLayoutFile((layout) => {
      console.log('[Pixel Agents] External layout change — pushing to webview');
      this.webview?.postMessage({ type: 'layoutLoaded', layout });
    });
  }

  dispose() {
    this.pixelAgentsServer?.stop();
    this.pixelAgentsServer = null;
    this.agentTerminalHandle?.dispose();
    this.agentTerminalHandle = null;
    this.agentTerminal = null;
    this.internalEngine.dispose();
    this.layoutWatcher?.dispose();
    this.layoutWatcher = null;
    this.store.dispose();
  }
}

function getWebviewContent(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const distPath = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
  const indexPath = vscode.Uri.joinPath(distPath, 'index.html').fsPath;

  let html = fs.readFileSync(indexPath, 'utf-8');

  html = html.replace(/(href|src)="\.\/([^"]+)"/g, (_match, attr, filePath) => {
    const fileUri = vscode.Uri.joinPath(distPath, filePath);
    const webviewUri = webview.asWebviewUri(fileUri);
    return `${attr}="${webviewUri}"`;
  });

  return html;
}

class OpenRouterAgentTerminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.writeEmitter.event;
  private input = '';
  private isOpen = false;

  constructor(
    private readonly engine: InternalAgentEngine,
    private readonly onClose: () => void,
  ) {}

  open(): void {
    this.isOpen = true;
    this.write('OpenRouter Agents terminal\r\n');
    this.write('Model: google/gemma-4-31b-it via OpenRouter\r\n');
    this.write('Commands: /team [path], /new [path], /agent <id> <message>, /stop <id>, /status, /help\r\n');
    this.prompt();
  }

  close(): void {
    this.isOpen = false;
    this.onClose();
    this.writeEmitter.dispose();
  }

  handleInput(data: string): void {
    for (const char of data) {
      if (char === '\r') {
        const command = this.input.trim();
        this.input = '';
        this.write('\r\n');
        void this.runCommand(command);
      } else if (char === '\u007f') {
        if (this.input.length > 0) {
          this.input = this.input.slice(0, -1);
          this.write('\b \b');
        }
      } else if (char >= ' ') {
        this.input += char;
        this.write(char);
      }
    }
  }

  write(text: string): void {
    if (!this.isOpen) return;
    this.writeEmitter.fire(text.replace(/\n/g, '\r\n'));
  }

  private prompt(): void {
    this.write('openrouter-agents> ');
  }

  private async runCommand(command: string): Promise<void> {
    if (!command) {
      this.prompt();
      return;
    }

    if (command === '/help') {
      this.write('Commands:\r\n');
      this.write('  /team [path]               Create five OpenRouter API-backed agents\r\n');
      this.write('  /new [path]                Create one OpenRouter API-backed agent\r\n');
      this.write('  /agent <id> <message>      Send a message to one agent\r\n');
      this.write('  /stop <id>                 Stop and remove an agent\r\n');
      this.write('  /status                    Show internal agents\r\n');
      this.write('  /clear                     Clear this terminal\r\n');
      this.prompt();
      return;
    }

    if (command === '/clear') {
      this.write('\x1b[2J\x1b[3J\x1b[H');
      this.prompt();
      return;
    }

    if (command === '/status') {
      for (const line of this.engine.statusLines()) {
        this.write(`${line}\r\n`);
      }
      this.prompt();
      return;
    }

    if (command.startsWith('/team')) {
      const folderPath = command.slice('/team'.length).trim() || undefined;
      const agents = this.engine.createDefaultTeam(folderPath);
      this.write(`Created OpenRouter team: ${agents.map((agent) => `agent-${agent.id}`).join(', ')}\r\n`);
      this.prompt();
      return;
    }

    if (command.startsWith('/new')) {
      const folderPath = command.slice('/new'.length).trim() || undefined;
      const agent = this.engine.createAgent(folderPath);
      this.write(`Created agent-${agent.id}\r\n`);
      this.prompt();
      return;
    }

    if (command.startsWith('/stop ')) {
      const id = Number.parseInt(command.slice('/stop '.length).trim(), 10);
      if (!Number.isFinite(id)) {
        this.write('Usage: /stop <id>\r\n');
      } else if (!this.engine.stopAgent(id)) {
        this.write(`Agent ${id} was not found.\r\n`);
      }
      this.prompt();
      return;
    }

    if (command.startsWith('/agent ')) {
      const rest = command.slice('/agent '.length).trim();
      const firstSpace = rest.indexOf(' ');
      const id = Number.parseInt(rest.slice(0, firstSpace), 10);
      const message = firstSpace === -1 ? '' : rest.slice(firstSpace + 1).trim();
      if (!Number.isFinite(id) || !message) {
        this.write('Usage: /agent <id> <message>\r\n');
        this.prompt();
        return;
      }
      try {
        await this.engine.sendMessage(id, message);
      } catch (err) {
        this.write(`${err instanceof Error ? err.message : String(err)}\r\n`);
      }
      this.prompt();
      return;
    }

    this.write('Unknown command. Try /help.\r\n');
    this.prompt();
  }
}
