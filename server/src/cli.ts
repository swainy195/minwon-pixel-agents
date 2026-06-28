#!/usr/bin/env node

/**
 * Standalone CLI entry point: `npx pixel-agents`
 *
 * Starts the Fastify server in standalone mode with SPA serving and WebSocket.
 * Loads all assets (PNGs -> SpriteData) on startup and caches in memory.
 * Each connecting WebSocket client receives the full state on webviewReady.
 */

import * as path from 'path';
import * as readline from 'readline';

import { AgentRuntime } from './agentRuntime.js';
import { AgentStateStore } from './agentStateStore.js';
import {
  loadCharacterSprites,
  loadDefaultLayout,
  loadFloorTiles,
  loadFurnitureAssets,
  loadPetSprites,
  loadWallTiles,
} from './assetLoader.js';
import type { AssetCache } from './clientMessageHandler.js';
import { readConfig, writeConfig } from './configPersistence.js';
import { loadDotEnv } from './envLoader.js';
import { FileStateAdapter } from './fileStateAdapter.js';
import { InternalAgentEngine } from './internal/agentEngine.js';
import { claudeProvider, copyHookScript } from './providers/index.js';
import { PixelAgentsServer } from './server.js';

// ── Argument parsing ──────────────────────────────────────────

interface CliArgs {
  port: number;
  host: string;
}

interface ConsoleController {
  close(): void;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { port: 3100, host: '127.0.0.1' };
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--port' || argv[i] === '-p') && argv[i + 1]) {
      args.port = parseInt(argv[i + 1], 10);
      i++;
    } else if (argv[i] === '--host' && argv[i + 1]) {
      args.host = argv[i + 1];
      i++;
    } else if (argv[i] === '--help') {
      console.log(`Usage: pixel-agents [options]

Options:
  --port, -p <number>   Port to listen on (default: 3100)
  --host <string>       Host to bind to (default: 127.0.0.1)
  --help                Show this help message`);
      process.exit(0);
    }
  }
  return args;
}

function configureOpenRouterDefaults(): void {
  const cfg = readConfig();
  const hasOpenRouterKey = !!process.env['OPENROUTER_API_KEY'];
  const hasOpenAiKey = !!process.env['OPENAI_API_KEY'];

  cfg.internalModel = {
    ...cfg.internalModel,
    provider: 'openai-compatible',
    baseUrl:
      process.env['OPENROUTER_BASE_URL'] ??
      (hasOpenRouterKey ? 'https://openrouter.ai/api/v1' : cfg.internalModel.baseUrl),
    model: process.env['OPENROUTER_MODEL'] ?? 'google/gemma-4-31b-it',
    apiKeyEnv: hasOpenRouterKey || !hasOpenAiKey ? 'OPENROUTER_API_KEY' : cfg.internalModel.apiKeyEnv,
  };
  writeConfig(cfg);
}

function startControlConsole(engine: InternalAgentEngine): ConsoleController {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'pixel-agents> ',
  });

  console.log('Control console: /agent <id> <message>, /new [path], /stop <id>, /status, /help');
  rl.prompt();

  rl.on('line', (line) => {
    void handleConsoleLine(line, engine).finally(() => rl.prompt());
  });

  return {
    close: () => rl.close(),
  };
}

async function handleConsoleLine(line: string, engine: InternalAgentEngine): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed) return;

  if (trimmed === '/help') {
    console.log('Commands:');
    console.log('  /new [path]                Create an internal API-backed agent');
    console.log('  /agent <id> <message>      Send a message to one agent');
    console.log('  /stop <id>                 Stop and remove an agent');
    console.log('  /status                    Show internal agents');
    console.log('  /help                      Show this help');
    return;
  }

  if (trimmed === '/status') {
    for (const status of engine.statusLines()) {
      console.log(status);
    }
    return;
  }

  if (trimmed.startsWith('/new')) {
    const folderPath = trimmed.slice('/new'.length).trim() || undefined;
    const agent = engine.createAgent(folderPath);
    console.log(`Created agent-${agent.id}. Send a message with /agent ${agent.id} <message>`);
    return;
  }

  if (trimmed.startsWith('/stop ')) {
    const id = Number.parseInt(trimmed.slice('/stop '.length).trim(), 10);
    if (!Number.isFinite(id)) {
      console.log('Usage: /stop <id>');
      return;
    }
    if (!engine.stopAgent(id)) {
      console.log(`Agent ${id} was not found.`);
    }
    return;
  }

  if (trimmed.startsWith('/agent ')) {
    const rest = trimmed.slice('/agent '.length).trim();
    const firstSpace = rest.indexOf(' ');
    if (firstSpace === -1) {
      console.log('Usage: /agent <id> <message>');
      return;
    }
    const id = Number.parseInt(rest.slice(0, firstSpace), 10);
    const message = rest.slice(firstSpace + 1).trim();
    if (!Number.isFinite(id) || !message) {
      console.log('Usage: /agent <id> <message>');
      return;
    }
    try {
      await engine.sendMessage(id, message);
    } catch (err) {
      console.log(err instanceof Error ? err.message : String(err));
    }
    return;
  }

  console.log('Unknown command. Try /help.');
}

// ── Main ──────────────────────────────────────────────────────

async function main(): Promise<void> {
  loadDotEnv(process.cwd());
  configureOpenRouterDefaults();

  const args = parseArgs(process.argv.slice(2));

  // dist/ contains both the CLI bundle and the assets/ + webview/ directories
  const distRoot = __dirname;
  const staticDir = path.join(distRoot, 'webview');

  // ── Load assets on startup (same pipeline as VS Code extension) ──
  console.log('[Pixel Agents] Loading assets...');
  const assetCache: AssetCache = {
    characters: await loadCharacterSprites(distRoot),
    pets: await loadPetSprites(distRoot),
    floorTiles: await loadFloorTiles(distRoot).then((t) => t?.sprites ?? null),
    wallTiles: await loadWallTiles(distRoot).then((t) => t?.sets ?? null),
    furniture: await loadFurnitureAssets(distRoot),
    defaultLayout: loadDefaultLayout(distRoot),
  };
  const charCount = assetCache.characters?.characters.length ?? 0;
  const petCount = assetCache.pets?.pets.length ?? 0;
  const furnitureCount = assetCache.furniture?.catalog.length ?? 0;
  console.log(
    `[Pixel Agents] Assets loaded: ${charCount} characters, ${petCount} pets, ${furnitureCount} furniture items`,
  );

  // ── Store + adapter (shared settings + standalone-scoped agents/seats) ──
  const store = new AgentStateStore();
  const adapter = new FileStateAdapter({ namespace: 'standalone' });
  store.setAdapter(adapter);

  // ── Create server ──
  const server = new PixelAgentsServer();

  try {
    // Create runtime first (before server.start, so we can pass it in)
    const runtime = new AgentRuntime(store, claudeProvider);
    const internalEngine = new InternalAgentEngine(store, {
      projectDir: process.cwd(),
      onConsoleLine: (line) => process.stdout.write(line),
    });

    // Wire hook events: HTTP POST -> runtime -> hookEventHandler -> agents
    server.onHookEvent((providerId, event) => {
      runtime.handleHookEvent(providerId, event);
    });

    // onSetHooksEnabled side effect: install/uninstall hooks when user toggles in UI.
    // Captures config from the outer scope after server.start().
    let currentConfig: { port: number; token: string } | null = null;
    const onSetHooksEnabled = async (enabled: boolean): Promise<void> => {
      if (!currentConfig) return;
      if (enabled) {
        await claudeProvider.installHooks(
          `http://127.0.0.1:${currentConfig.port}`,
          currentConfig.token,
        );
        copyHookScript(distRoot);
        console.log('[Pixel Agents] Hooks installed (user toggle)');
      } else {
        await claudeProvider.uninstallHooks();
        console.log('[Pixel Agents] Hooks uninstalled (user toggle)');
      }
    };

    const config = await server.start({
      store,
      runtime,
      internalEngine,
      embedded: false,
      host: args.host,
      port: args.port,
      staticDir,
      assetCache,
      onSetHooksEnabled,
    });
    currentConfig = { port: config.port, token: config.token };

    // Sync runtime refs with persisted settings BEFORE first scan tick
    runtime.hooksEnabled.current = adapter.getSetting('pixel-agents.hooksEnabled', true);
    runtime.watchAllSessions.current = adapter.getSetting('pixel-agents.watchAllSessions', false);

    // Install hooks on startup if the persisted setting says so
    if (runtime.hooksEnabled.current) {
      try {
        await claudeProvider.installHooks(`http://127.0.0.1:${config.port}`, config.token);
        copyHookScript(distRoot);
        console.log('[Pixel Agents] Hooks installed');
      } catch (err) {
        console.error('[Pixel Agents] Failed to install hooks:', err);
      }
    }

    // Legacy Claude discovery is opt-in. Internal API agents do not need Claude
    // hooks, JSONL transcripts, or ~/.claude scanning.
    if (runtime.hooksEnabled.current) {
      const cwd = process.cwd();
      const dirs = claudeProvider.getSessionDirs?.(cwd);
      if (dirs && dirs[0]) {
        const projectDir = dirs[0];
        console.log(`[Pixel Agents] Scanning project dir: ${projectDir}`);
        runtime.startProjectScan(projectDir);
        runtime.startExternalScanning(projectDir);
        runtime.startStaleCheck();
      }
    }

    console.log(`\n  Pixel Agents server running at http://${args.host}:${config.port}\n`);
    const consoleController = startControlConsole(internalEngine);

    // ── Graceful shutdown ──
    function shutdown(): void {
      console.log('\nShutting down...');
      consoleController.close();
      internalEngine.dispose();
      runtime.dispose();
      server.stop();
      process.exit(0);
    }

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
