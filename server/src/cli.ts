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
import { configureOpenRouterInternalModelDefaults } from './configPersistence.js';
import { loadDotEnv } from './envLoader.js';
import { FileStateAdapter } from './fileStateAdapter.js';
import { InternalAgentEngine } from './internal/agentEngine.js';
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

function startControlConsole(engine: InternalAgentEngine): ConsoleController {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'pixel-agents> ',
  });

  console.log('Control console: /agent <id> <message>, /team [path], /new [path], /stop <id>, /status, /help');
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
    console.log('  /team [path]               Create five OpenRouter API-backed agents');
    console.log('  /new [path]                Create one OpenRouter API-backed agent');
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

  if (trimmed.startsWith('/team')) {
    const folderPath = trimmed.slice('/team'.length).trim() || undefined;
    const agents = engine.createDefaultTeam(folderPath);
    console.log(`Created OpenRouter team: ${agents.map((agent) => `agent-${agent.id}`).join(', ')}`);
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
  configureOpenRouterInternalModelDefaults();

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
    const internalEngine = new InternalAgentEngine(store, {
      projectDir: process.cwd(),
      onConsoleLine: (line) => process.stdout.write(line),
    });

    const config = await server.start({
      store,
      internalEngine,
      embedded: false,
      host: args.host,
      port: args.port,
      staticDir,
      assetCache,
    });

    console.log(`\n  Pixel Agents server running at http://${args.host}:${config.port}\n`);
    const consoleController = startControlConsole(internalEngine);

    // ── Graceful shutdown ──
    function shutdown(): void {
      console.log('\nShutting down...');
      consoleController.close();
      internalEngine.dispose();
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
