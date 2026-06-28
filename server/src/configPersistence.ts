import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { CONFIG_FILE_NAME, LAYOUT_FILE_DIR } from './constants.js';

export interface AdapterSettings {
  soundEnabled: boolean;
  lastSeenVersion: string;
  alwaysShowLabels: boolean;
  watchAllSessions: boolean;
  hooksEnabled: boolean;
  hooksInfoShown: boolean;
}

export interface InternalModelSettings {
  provider: 'openai-compatible';
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  defaultSystemPrompt: string;
  temperature: number;
  maxTokens: number;
  toolPermissionMode: 'ask' | 'auto-safe' | 'disabled';
}

/** All keys in AdapterSettings. Used by adapters to map `pixel-agents.foo` → `foo`. */
export const ADAPTER_SETTING_KEYS = [
  'soundEnabled',
  'lastSeenVersion',
  'alwaysShowLabels',
  'watchAllSessions',
  'hooksEnabled',
  'hooksInfoShown',
] as const;

export type AdapterSettingKey = (typeof ADAPTER_SETTING_KEYS)[number];

/** Namespaces = adapter identities sharing the same config.json file. */
export type ConfigNamespace = 'vscode' | 'standalone';

export interface PixelAgentsConfig {
  vscode: AdapterSettings;
  standalone: AdapterSettings;
  externalAssetDirectories: string[];
  internalModel: InternalModelSettings;
}

const DEFAULT_ADAPTER_SETTINGS: AdapterSettings = {
  soundEnabled: true,
  lastSeenVersion: '',
  alwaysShowLabels: false,
  watchAllSessions: false,
  hooksEnabled: false,
  hooksInfoShown: false,
};

function defaultInternalModelSettings(): InternalModelSettings {
  return {
    provider: 'openai-compatible',
    baseUrl:
      process.env['OPENROUTER_BASE_URL'] ??
      'https://openrouter.ai/api/v1',
    model: process.env['OPENROUTER_MODEL'] ?? 'google/gemma-4-31b-it',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    defaultSystemPrompt:
      'You are a helpful coding agent running inside Pixel Agents. Be concise, practical, and explain important actions before taking them.',
    temperature: 0.2,
    maxTokens: 4096,
    toolPermissionMode: 'ask',
  };
}

function getConfigFilePath(): string {
  return path.join(os.homedir(), LAYOUT_FILE_DIR, CONFIG_FILE_NAME);
}

/** Coerce a loose object into a valid AdapterSettings with defaults for missing/wrong-typed fields. */
function parseAdapterSettings(raw: unknown): AdapterSettings {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<AdapterSettings>;
  return {
    soundEnabled:
      typeof obj.soundEnabled === 'boolean'
        ? obj.soundEnabled
        : DEFAULT_ADAPTER_SETTINGS.soundEnabled,
    lastSeenVersion:
      typeof obj.lastSeenVersion === 'string'
        ? obj.lastSeenVersion
        : DEFAULT_ADAPTER_SETTINGS.lastSeenVersion,
    alwaysShowLabels:
      typeof obj.alwaysShowLabels === 'boolean'
        ? obj.alwaysShowLabels
        : DEFAULT_ADAPTER_SETTINGS.alwaysShowLabels,
    watchAllSessions:
      typeof obj.watchAllSessions === 'boolean'
        ? obj.watchAllSessions
        : DEFAULT_ADAPTER_SETTINGS.watchAllSessions,
    hooksEnabled:
      typeof obj.hooksEnabled === 'boolean'
        ? obj.hooksEnabled
        : DEFAULT_ADAPTER_SETTINGS.hooksEnabled,
    hooksInfoShown:
      typeof obj.hooksInfoShown === 'boolean'
        ? obj.hooksInfoShown
        : DEFAULT_ADAPTER_SETTINGS.hooksInfoShown,
  };
}

function parseInternalModelSettings(raw: unknown): InternalModelSettings {
  const obj =
    raw && typeof raw === 'object' ? (raw as Partial<InternalModelSettings>) : {};
  const defaults = defaultInternalModelSettings();
  const mode =
    obj.toolPermissionMode === 'ask' ||
    obj.toolPermissionMode === 'auto-safe' ||
    obj.toolPermissionMode === 'disabled'
      ? obj.toolPermissionMode
      : defaults.toolPermissionMode;
  return {
    provider: 'openai-compatible',
    baseUrl:
      typeof obj.baseUrl === 'string' && obj.baseUrl.trim()
        ? obj.baseUrl
        : defaults.baseUrl,
    model:
      typeof obj.model === 'string' && obj.model.trim()
        ? obj.model
        : defaults.model,
    apiKeyEnv:
      typeof obj.apiKeyEnv === 'string' && obj.apiKeyEnv.trim()
        ? obj.apiKeyEnv
        : defaults.apiKeyEnv,
    defaultSystemPrompt:
      typeof obj.defaultSystemPrompt === 'string' && obj.defaultSystemPrompt.trim()
        ? obj.defaultSystemPrompt
        : defaults.defaultSystemPrompt,
    temperature:
      typeof obj.temperature === 'number'
        ? obj.temperature
        : defaults.temperature,
    maxTokens: typeof obj.maxTokens === 'number' ? obj.maxTokens : defaults.maxTokens,
    toolPermissionMode: mode,
  };
}

function defaultConfig(): PixelAgentsConfig {
  return {
    vscode: { ...DEFAULT_ADAPTER_SETTINGS },
    standalone: { ...DEFAULT_ADAPTER_SETTINGS },
    externalAssetDirectories: [],
    internalModel: defaultInternalModelSettings(),
  };
}

export function readConfig(): PixelAgentsConfig {
  const filePath = getConfigFilePath();
  try {
    if (!fs.existsSync(filePath)) {
      return defaultConfig();
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<PixelAgentsConfig>;
    return {
      vscode: parseAdapterSettings(parsed.vscode),
      standalone: parseAdapterSettings(parsed.standalone),
      externalAssetDirectories: Array.isArray(parsed.externalAssetDirectories)
        ? parsed.externalAssetDirectories.filter((d): d is string => typeof d === 'string')
        : [],
      internalModel: parseInternalModelSettings(parsed.internalModel),
    };
  } catch (err) {
    console.error('[Pixel Agents] Failed to read config file:', err);
    return defaultConfig();
  }
}

export function writeConfig(config: PixelAgentsConfig): void {
  const filePath = getConfigFilePath();
  const dir = path.dirname(filePath);
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const json = JSON.stringify(config, null, 2);
    const tmpPath = filePath + '.tmp';
    fs.writeFileSync(tmpPath, json, 'utf-8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.error('[Pixel Agents] Failed to write config file:', err);
  }
}

export function configureOpenRouterInternalModelDefaults(): void {
  const cfg = readConfig();
  cfg.internalModel = {
    ...cfg.internalModel,
    provider: 'openai-compatible',
    baseUrl: process.env['OPENROUTER_BASE_URL'] ?? 'https://openrouter.ai/api/v1',
    model: process.env['OPENROUTER_MODEL'] ?? 'google/gemma-4-31b-it',
    apiKeyEnv: 'OPENROUTER_API_KEY',
  };
  writeConfig(cfg);
}
