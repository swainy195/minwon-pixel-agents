/**
 * Browser runtime mock — fetches assets and injects the same postMessage
 * events the VS Code extension would send.
 *
 * In Vite dev, it prefers pre-decoded JSON endpoints from middleware.
 * In plain browser builds, it falls back to decoding PNGs at runtime.
 *
 * Only imported in browser runtime; tree-shaken from VS Code webview runtime.
 */

import { rgbaToHex } from '../../core/src/assets/colorUtils.ts';
import {
  CHAR_FRAME_H,
  CHAR_FRAME_W,
  CHAR_FRAMES_PER_ROW,
  CHARACTER_DIRECTIONS,
  FLOOR_TILE_SIZE,
  WALL_BITMASK_COUNT,
  WALL_GRID_COLS,
  WALL_PIECE_HEIGHT,
  WALL_PIECE_WIDTH,
} from '../../core/src/assets/constants.ts';
import type {
  AssetIndex,
  CatalogEntry,
  CharacterDirectionSprites,
} from '../../core/src/assets/types.ts';

interface MockPayload {
  characters: CharacterDirectionSprites[];
  floorSprites: string[][][];
  wallSets: string[][][][];
  furnitureCatalog: CatalogEntry[];
  furnitureSprites: Record<string, string[][]>;
  layout: unknown;
}

// ── Module-level state ─────────────────────────────────────────────────────────

let mockPayload: MockPayload | null = null;

// ── PNG decode helpers (browser fallback) ───────────────────────────────────

interface DecodedPng {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

function getPixel(
  data: Uint8ClampedArray,
  width: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [data[idx], data[idx + 1], data[idx + 2], data[idx + 3]];
}

function readSprite(
  png: DecodedPng,
  width: number,
  height: number,
  offsetX = 0,
  offsetY = 0,
): string[][] {
  const sprite: string[][] = [];
  for (let y = 0; y < height; y++) {
    const row: string[] = [];
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = getPixel(png.data, png.width, offsetX + x, offsetY + y);
      row.push(rgbaToHex(r, g, b, a));
    }
    sprite.push(row);
  }
  return sprite;
}

async function decodePng(url: string): Promise<DecodedPng> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch PNG: ${url} (${res.status.toString()})`);
  }
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Failed to create 2d canvas context for PNG decode');
  }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { width: canvas.width, height: canvas.height, data: imageData.data };
}

async function fetchJsonOptional<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function getIndexedAssetPath(kind: 'characters' | 'floors' | 'walls', relPath: string): string {
  return relPath.startsWith(`${kind}/`) ? relPath : `${kind}/${relPath}`;
}

async function decodeCharactersFromPng(
  base: string,
  index: AssetIndex,
): Promise<CharacterDirectionSprites[]> {
  const sprites: CharacterDirectionSprites[] = [];
  for (const relPath of index.characters) {
    const png = await decodePng(`${base}assets/${getIndexedAssetPath('characters', relPath)}`);
    const byDir: CharacterDirectionSprites = { down: [], up: [], right: [] };

    for (let dirIdx = 0; dirIdx < CHARACTER_DIRECTIONS.length; dirIdx++) {
      const dir = CHARACTER_DIRECTIONS[dirIdx];
      const rowOffsetY = dirIdx * CHAR_FRAME_H;
      const frames: string[][][] = [];
      for (let frame = 0; frame < CHAR_FRAMES_PER_ROW; frame++) {
        frames.push(readSprite(png, CHAR_FRAME_W, CHAR_FRAME_H, frame * CHAR_FRAME_W, rowOffsetY));
      }
      byDir[dir] = frames;
    }

    sprites.push(byDir);
  }
  return sprites;
}

async function decodeFloorsFromPng(base: string, index: AssetIndex): Promise<string[][][]> {
  const floors: string[][][] = [];
  for (const relPath of index.floors) {
    const png = await decodePng(`${base}assets/${getIndexedAssetPath('floors', relPath)}`);
    floors.push(readSprite(png, FLOOR_TILE_SIZE, FLOOR_TILE_SIZE));
  }
  return floors;
}

async function decodeWallsFromPng(base: string, index: AssetIndex): Promise<string[][][][]> {
  const wallSets: string[][][][] = [];
  for (const relPath of index.walls) {
    const png = await decodePng(`${base}assets/${getIndexedAssetPath('walls', relPath)}`);
    const set: string[][][] = [];
    for (let mask = 0; mask < WALL_BITMASK_COUNT; mask++) {
      const ox = (mask % WALL_GRID_COLS) * WALL_PIECE_WIDTH;
      const oy = Math.floor(mask / WALL_GRID_COLS) * WALL_PIECE_HEIGHT;
      set.push(readSprite(png, WALL_PIECE_WIDTH, WALL_PIECE_HEIGHT, ox, oy));
    }
    wallSets.push(set);
  }
  return wallSets;
}

async function decodeFurnitureFromPng(
  base: string,
  catalog: CatalogEntry[],
): Promise<Record<string, string[][]>> {
  const sprites: Record<string, string[][]> = {};
  for (const entry of catalog) {
    const png = await decodePng(`${base}assets/${entry.furniturePath}`);
    sprites[entry.id] = readSprite(png, entry.width, entry.height);
  }
  return sprites;
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Call before createRoot() in main.tsx.
 * Fetches all pre-decoded assets from the Vite dev server and stores them
 * for dispatchMockMessages().
 */
export async function initBrowserMock(): Promise<void> {
  console.log('[BrowserMock] Loading assets...');

  const base = import.meta.env.BASE_URL; // '/' in dev, '/sub/' with a subpath, './' in production

  const [assetIndex, catalog] = await Promise.all([
    fetch(`${base}assets/asset-index.json`).then((r) => r.json()) as Promise<AssetIndex>,
    fetch(`${base}assets/furniture-catalog.json`).then((r) => r.json()) as Promise<CatalogEntry[]>,
  ]);

  const shouldTryDecoded = import.meta.env.DEV;
  const [decodedCharacters, decodedFloors, decodedWalls, decodedFurniture] = shouldTryDecoded
    ? await Promise.all([
        fetchJsonOptional<CharacterDirectionSprites[]>(`${base}assets/decoded/characters.json`),
        fetchJsonOptional<string[][][]>(`${base}assets/decoded/floors.json`),
        fetchJsonOptional<string[][][][]>(`${base}assets/decoded/walls.json`),
        fetchJsonOptional<Record<string, string[][]>>(`${base}assets/decoded/furniture.json`),
      ])
    : [null, null, null, null];

  const hasDecoded = !!(decodedCharacters && decodedFloors && decodedWalls && decodedFurniture);

  if (!hasDecoded) {
    if (shouldTryDecoded) {
      console.log('[BrowserMock] Decoded JSON not found, decoding PNG assets in browser...');
    } else {
      console.log('[BrowserMock] Decoding PNG assets in browser...');
    }
  }

  const [characters, floorSprites, wallSets, furnitureSprites] = hasDecoded
    ? [decodedCharacters!, decodedFloors!, decodedWalls!, decodedFurniture!]
    : await Promise.all([
        decodeCharactersFromPng(base, assetIndex),
        decodeFloorsFromPng(base, assetIndex),
        decodeWallsFromPng(base, assetIndex),
        decodeFurnitureFromPng(base, catalog),
      ]);

  const layout = assetIndex.defaultLayout
    ? await fetch(`${base}assets/${assetIndex.defaultLayout}`).then((r) => r.json())
    : null;

  mockPayload = {
    characters,
    floorSprites,
    wallSets,
    furnitureCatalog: catalog,
    furnitureSprites,
    layout,
  };

  console.log(
    `[BrowserMock] Ready (${hasDecoded ? 'decoded-json' : 'browser-png-decode'}) — ${characters.length} chars, ${floorSprites.length} floors, ${wallSets.length} wall sets, ${catalog.length} furniture items`,
  );
}

/**
 * Call inside a useEffect in App.tsx -- after the window message listener
 * in useExtensionMessages has been registered.
 *
 * Only used in Vite dev mode (npm run dev). In standalone server mode and
 * VS Code mode, the server/extension sends all state over the transport.
 */
export function dispatchMockMessages(): void {
  if (!mockPayload) return;

  const { characters, floorSprites, wallSets, furnitureCatalog, furnitureSprites, layout } =
    mockPayload;

  function dispatch(data: unknown): void {
    window.dispatchEvent(new MessageEvent('message', { data }));
  }

  // Must match the load order defined in CLAUDE.md:
  // characterSpritesLoaded -> floorTilesLoaded -> wallTilesLoaded -> furnitureAssetsLoaded -> layoutLoaded
  dispatch({ type: 'characterSpritesLoaded', characters });
  dispatch({ type: 'floorTilesLoaded', sprites: floorSprites });
  dispatch({ type: 'wallTilesLoaded', sets: wallSets });
  dispatch({ type: 'furnitureAssetsLoaded', catalog: furnitureCatalog, sprites: furnitureSprites });
  dispatch({ type: 'layoutLoaded', layout });
  dispatch({
    type: 'settingsLoaded',
    soundEnabled: false,
    extensionVersion: '1.3.0',
    lastSeenVersion: '1.2',
  });
  dispatch({
    type: 'providerCapabilities',
    readingTools: ['Read', 'Grep', 'Glob', 'LS', 'WebSearch'],
    subagentToolNames: ['Task', 'Agent'],
  });
  dispatch({
    type: 'workspaceFolders',
    folders: [{ name: 'complaint-draft-multi-agent', path: 'C:\\demo\\complaint-draft-multi-agent' }],
  });
  for (const agent of complaintAgents) {
    dispatch({ type: 'agentCreated', id: agent.id, folderName: 'complaint-draft-multi-agent' });
  }
  for (const agent of complaintAgents) {
    dispatch({
      type: 'agentTeamInfo',
      id: agent.id,
      teamName: 'Complaint Draft Multi-Agent',
      agentName: agent.name,
      isTeamLead: agent.id === complaintLeadAgentId,
      leadAgentId: agent.id === complaintLeadAgentId ? undefined : complaintLeadAgentId,
    });
  }

  startDemoAgentLoop(dispatch);

  console.log('[BrowserMock] Messages dispatched');
}

const complaintLeadAgentId = 1;

const complaintAgents = [
  { id: 1, name: 'Coordinator' },
  { id: 2, name: 'Intake Parser' },
  { id: 3, name: 'Category Classifier' },
  { id: 4, name: 'Policy Router' },
  { id: 5, name: 'Draft Writer' },
] as const;

type DemoOfficeStateRef = {
  current?: {
    characters: Map<number, unknown>;
    walkableTiles: Array<{ col: number; row: number }>;
    walkToTile: (agentId: number, col: number, row: number) => boolean;
  } | null;
};

declare global {
  interface Window {
    __pixelAgentsDemoStarted?: boolean;
    __officeStateRef?: DemoOfficeStateRef;
  }
}

function startDemoAgentLoop(dispatch: (data: unknown) => void): void {
  if (window.__pixelAgentsDemoStarted) return;
  window.__pixelAgentsDemoStarted = true;

  const agentIds = complaintAgents.map((agent) => agent.id);
  let toolSeq = 0;
  let tokenSeq = 0;

  function randomWalk(agentId: number): void {
    const os = window.__officeStateRef?.current;
    if (!os || !os.characters.has(agentId) || os.walkableTiles.length === 0) return;
    const target = os.walkableTiles[Math.floor(Math.random() * os.walkableTiles.length)];
    dispatch({ type: 'agentStatus', id: agentId, status: 'waiting', awaitingInput: false });
    os.walkToTile(agentId, target.col, target.row);
  }

  function startWork(
    agentId: number,
    toolName: string,
    status: string,
    durationMs = 2600,
    permissionWait = false,
  ): void {
    const toolId = `complaint-${agentId}-${toolSeq++}`;
    dispatch({ type: 'agentStatus', id: agentId, status: 'active' });
    dispatch({
      type: 'agentToolStart',
      id: agentId,
      toolId,
      toolName,
      status,
      permissionActive: permissionWait,
    });
    if (permissionWait) {
      window.setTimeout(() => dispatch({ type: 'agentToolPermission', id: agentId }), 700);
      window.setTimeout(() => dispatch({ type: 'agentToolPermissionClear', id: agentId }), 2100);
    }
    window.setTimeout(() => dispatch({ type: 'agentToolDone', id: agentId, toolId }), durationMs);
    window.setTimeout(() => dispatch({ type: 'agentToolsClear', id: agentId }), durationMs + 950);
    window.setTimeout(
      () =>
        dispatch({
          type: 'agentTokenUsage',
          id: agentId,
          inputTokens: 1200 + tokenSeq * 173,
          outputTokens: 260 + tokenSeq++ * 41,
        }),
      durationMs + 300,
    );
  }

  function markWaiting(agentId: number, awaitingInput = false): void {
    dispatch({ type: 'agentStatus', id: agentId, status: 'waiting', awaitingInput });
  }

  function runComplaintCycle(): void {
    startWork(1, 'Read', 'Reading incoming complaint queue', 2600);
    startWork(2, 'Read', 'Extracting petitioner facts', 3200);

    window.setTimeout(() => {
      startWork(3, 'Grep', 'Matching complaint taxonomy', 3000);
      startWork(4, 'WebSearch', 'Checking routing rules', 3600);
    }, 2200);

    window.setTimeout(() => {
      startWork(1, 'Agent', 'Coordinating five-agent review', 3600);
      startWork(5, 'Write', 'Drafting response outline', 4200);
    }, 5200);

    window.setTimeout(() => {
      startWork(3, 'Edit', 'Refining final category', 2800);
      startWork(4, 'Read', 'Verifying responsible department', 3000, true);
      startWork(5, 'Write', 'Preparing civil complaint reply', 4300);
    }, 9000);

    window.setTimeout(() => {
      markWaiting(1, true);
      markWaiting(2);
      markWaiting(3);
      markWaiting(4);
      markWaiting(5);
    }, 14500);
  }

  window.setTimeout(runComplaintCycle, 1200);

  window.setInterval(() => {
    for (const id of agentIds) randomWalk(id);
  }, 5500);

  window.setInterval(runComplaintCycle, 19000);
}
