import * as fs from 'fs';
import * as path from 'path';

export function loadDotEnv(cwd: string): void {
  const envPath = path.join(cwd, '.env');
  if (!fs.existsSync(envPath)) return;

  try {
    const raw = fs.readFileSync(envPath, 'utf-8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
      if (!match) continue;

      const key = match[1];
      if (process.env[key] !== undefined) continue;
      process.env[key] = unquoteEnvValue(match[2]);
    }
  } catch (err) {
    console.warn('[Pixel Agents] Failed to load .env:', err);
  }
}

function unquoteEnvValue(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  const hashIndex = trimmed.indexOf(' #');
  return hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex).trim();
}
