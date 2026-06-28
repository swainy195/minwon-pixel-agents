import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentStateStore } from '../src/agentStateStore.js';
import { InternalAgentEngine } from '../src/internal/agentEngine.js';
import { OpenAICompatibleModelProvider } from '../src/internal/modelProvider.js';

describe('InternalAgentEngine', () => {
  let tempHome: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-internal-agent-test-'));
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    fs.rmSync(tempHome, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('creates an internal hooks-only agent and session log without Claude state', () => {
    const store = new AgentStateStore();
    const engine = new InternalAgentEngine(store, { projectDir: tempHome });

    const agent = engine.createAgent();

    expect(agent.providerId).toBe('internal');
    expect(agent.hooksOnly).toBe(true);
    expect(agent.jsonlFile).toContain(path.join('.pixel-agents', 'sessions'));
    expect(fs.existsSync(agent.jsonlFile)).toBe(true);
    expect(store.get(agent.id)).toBe(agent);
  });

  it('creates a five-agent OpenRouter team', () => {
    const store = new AgentStateStore();
    const engine = new InternalAgentEngine(store, { projectDir: tempHome });

    const agents = engine.createDefaultTeam();

    expect(agents).toHaveLength(5);
    expect(store.size).toBe(5);
    expect(agents.map((agent) => agent.providerId)).toEqual([
      'internal',
      'internal',
      'internal',
      'internal',
      'internal',
    ]);
    expect(agents.map((agent) => agent.agentName)).toEqual([
      'Coordinator',
      'Researcher',
      'Planner',
      'Implementer',
      'Reviewer',
    ]);
    expect(agents[0].isTeamLead).toBe(true);
    expect(agents.slice(1).every((agent) => agent.leadAgentId === agents[0].id)).toBe(true);
  });

  it('streams a model response through existing UI broadcasts', async () => {
    const store = new AgentStateStore();
    const broadcasts: Record<string, unknown>[] = [];
    store.on('broadcast', (message) => broadcasts.push(message));
    const engine = new InternalAgentEngine(store, { projectDir: tempHome });
    const agent = engine.createAgent();
    vi.spyOn(OpenAICompatibleModelProvider.prototype, 'streamChat').mockImplementation(
      async (_messages, callbacks) => {
        callbacks?.onText?.('hello');
        return { content: 'hello', inputTokens: 3, outputTokens: 2 };
      },
    );

    await engine.sendMessage(agent.id, 'say hi');

    expect(broadcasts.map((m) => m.type)).toContain('agentToolStart');
    expect(broadcasts.map((m) => m.type)).toContain('agentToolDone');
    expect(broadcasts.map((m) => m.type)).toContain('agentToolsClear');
    expect(broadcasts).toContainEqual({
      type: 'agentTokenUsage',
      id: agent.id,
      inputTokens: 3,
      outputTokens: 2,
    });
    expect(store.get(agent.id)?.isWaiting).toBe(true);
  });
});
