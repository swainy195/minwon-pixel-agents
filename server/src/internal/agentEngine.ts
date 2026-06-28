import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AgentStateStore } from '../agentStateStore.js';
import { readConfig } from '../configPersistence.js';
import { LAYOUT_FILE_DIR } from '../constants.js';
import type { AgentState } from '../types.js';
import type { ModelMessage } from './modelProvider.js';
import { OpenAICompatibleModelProvider } from './modelProvider.js';

export interface InternalAgentEngineOptions {
  projectDir?: string;
  onConsoleLine?: (line: string) => void;
}

interface InternalAgentSession {
  agentId: number;
  sessionId: string;
  messages: ModelMessage[];
  controller: AbortController | null;
  logFile: string;
}

interface CreateInternalAgentOptions {
  teamName?: string;
  agentName?: string;
  isTeamLead?: boolean;
  leadAgentId?: number;
  teamUsesTmux?: boolean;
}

export const INTERNAL_READING_TOOLS = new Set(['read_file', 'list_files', 'search_text']);
export const INTERNAL_SUBAGENT_TOOLS = new Set(['spawn_agent']);
const DEFAULT_TEAM_NAME = 'OpenRouter Gemma Team';
const DEFAULT_TEAM_ROLES = [
  'Coordinator',
  'Researcher',
  'Planner',
  'Implementer',
  'Reviewer',
] as const;

export class InternalAgentEngine {
  private readonly sessions = new Map<number, InternalAgentSession>();

  constructor(
    private readonly store: AgentStateStore,
    private readonly options: InternalAgentEngineOptions = {},
  ) {}

  createDefaultTeam(folderPath?: string): AgentState[] {
    const agents: AgentState[] = [];
    let leadAgentId: number | undefined;
    for (const [index, role] of DEFAULT_TEAM_ROLES.entries()) {
      const agent = this.createAgent(folderPath, {
        teamName: DEFAULT_TEAM_NAME,
        agentName: role,
        isTeamLead: index === 0,
        leadAgentId,
        teamUsesTmux: false,
      });
      if (index === 0) {
        leadAgentId = agent.id;
        agent.leadAgentId = undefined;
      } else {
        agent.leadAgentId = leadAgentId;
      }
      agents.push(agent);
    }
    this.store.persist();
    return agents;
  }

  createAgent(folderPath?: string, options: CreateInternalAgentOptions = {}): AgentState {
    const id = this.store.nextAgentId.current++;
    const sessionId = crypto.randomUUID();
    const projectDir = folderPath ?? this.options.projectDir ?? process.cwd();
    const sessionDir = path.join(os.homedir(), LAYOUT_FILE_DIR, 'sessions');
    const logFile = path.join(sessionDir, `${sessionId}.jsonl`);
    fs.mkdirSync(sessionDir, { recursive: true });

    const agent: AgentState = {
      id,
      sessionId,
      terminalRef: undefined,
      isExternal: false,
      projectDir,
      jsonlFile: logFile,
      fileOffset: 0,
      lineBuffer: '',
      activeToolIds: new Set(),
      activeToolStatuses: new Map(),
      activeToolNames: new Map(),
      activeSubagentToolIds: new Map(),
      activeSubagentToolNames: new Map(),
      backgroundAgentToolIds: new Set(),
      isWaiting: true,
      permissionSent: false,
      hadToolsInTurn: false,
      lastDataAt: Date.now(),
      linesProcessed: 0,
      seenUnknownRecordTypes: new Set(),
      hookDelivered: true,
      hooksOnly: true,
      providerId: 'internal',
      inputTokens: 0,
      outputTokens: 0,
      folderName: path.basename(projectDir),
      teamName: options.teamName,
      agentName: options.agentName,
      isTeamLead: options.isTeamLead,
      leadAgentId: options.leadAgentId,
      teamUsesTmux: options.teamUsesTmux,
    };

    const config = readConfig();
    const systemPrompt = options.agentName
      ? `${config.internalModel.defaultSystemPrompt}\n\nYou are the ${options.agentName} in a five-agent OpenRouter team. Coordinate with the user's intent, stay concise, and focus on your role.`
      : config.internalModel.defaultSystemPrompt;
    const session: InternalAgentSession = {
      agentId: id,
      sessionId,
      messages: [{ role: 'system', content: systemPrompt }],
      controller: null,
      logFile,
    };

    this.sessions.set(id, session);
    this.appendSessionLog(session, { type: 'sessionStart', projectDir });
    this.store.set(id, agent);
    this.store.persist();
    this.store.broadcast({ type: 'agentStatus', id, status: 'waiting', awaitingInput: true });
    if (options.teamName) {
      this.store.broadcast({
        type: 'agentTeamInfo',
        id,
        teamName: options.teamName,
        agentName: options.agentName,
        isTeamLead: options.isTeamLead,
        leadAgentId: options.leadAgentId,
        teamUsesTmux: options.teamUsesTmux,
      });
    }
    this.log(`[agent-${id}] created in ${projectDir}`);
    return agent;
  }

  async sendMessage(agentId: number, content: string): Promise<void> {
    const session = this.sessions.get(agentId);
    const agent = this.store.get(agentId);
    if (!session || !agent) {
      throw new Error(`Agent ${agentId} does not exist.`);
    }
    if (session.controller) {
      throw new Error(`Agent ${agentId} is already running.`);
    }

    const config = readConfig();
    const provider = new OpenAICompatibleModelProvider(config.internalModel);
    const controller = new AbortController();
    const toolId = `internal-model-${Date.now()}`;
    session.controller = controller;
    session.messages.push({ role: 'user', content });
    this.appendSessionLog(session, { type: 'user', content });

    agent.isWaiting = false;
    agent.lastDataAt = Date.now();
    this.store.broadcast({ type: 'agentStatus', id: agentId, status: 'active' });
    this.store.broadcast({
      type: 'agentToolStart',
      id: agentId,
      toolId,
      status: `Thinking with ${config.internalModel.model}`,
      toolName: 'Thinking',
    });
    this.log(`[agent-${agentId}] user: ${content}`);

    let assistantText = '';
    try {
      this.log(`[agent-${agentId}] assistant: `);
      const response = await provider.streamChat(session.messages, {
        signal: controller.signal,
        onText: (text) => {
          assistantText += text;
          this.logChunk(text);
        },
      });
      if (assistantText) this.log('');
      session.messages.push({ role: 'assistant', content: response.content });
      this.appendSessionLog(session, { type: 'assistant', content: response.content });
      agent.inputTokens += response.inputTokens;
      agent.outputTokens += response.outputTokens;
      this.store.broadcast({
        type: 'agentTokenUsage',
        id: agentId,
        inputTokens: agent.inputTokens,
        outputTokens: agent.outputTokens,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.appendSessionLog(session, { type: 'error', message });
      this.log(`\n[agent-${agentId}] error: ${message}`);
      session.messages.push({
        role: 'assistant',
        content: `I could not complete that request: ${message}`,
      });
    } finally {
      session.controller = null;
      agent.isWaiting = true;
      agent.lastDataAt = Date.now();
      this.store.broadcast({ type: 'agentToolDone', id: agentId, toolId });
      this.store.broadcast({ type: 'agentToolsClear', id: agentId });
      this.store.broadcast({ type: 'agentStatus', id: agentId, status: 'waiting' });
      this.store.persist();
    }
  }

  stopAgent(agentId: number): boolean {
    const session = this.sessions.get(agentId);
    if (!session) return false;
    session.controller?.abort();
    this.sessions.delete(agentId);
    const agent = this.store.get(agentId);
    if (agent) {
      this.appendSessionLog(session, { type: 'sessionEnd', reason: 'user-stop' });
    }
    this.store.delete(agentId);
    this.store.persist();
    this.log(`[agent-${agentId}] stopped`);
    return true;
  }

  statusLines(): string[] {
    if (this.sessions.size === 0) return ['No internal agents are running.'];
    return [...this.sessions.values()].map((session) => {
      const agent = this.store.get(session.agentId);
      const state = session.controller ? 'running' : agent?.isWaiting ? 'waiting' : 'idle';
      return `agent-${session.agentId}: ${state} (${agent?.projectDir ?? 'unknown project'})`;
    });
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      session.controller?.abort();
    }
    this.sessions.clear();
  }

  private appendSessionLog(session: InternalAgentSession, record: Record<string, unknown>): void {
    const line = JSON.stringify({ ...record, at: new Date().toISOString() });
    fs.appendFileSync(session.logFile, `${line}\n`, 'utf-8');
  }

  private log(line: string): void {
    this.options.onConsoleLine?.(`${line}\n`);
  }

  private logChunk(text: string): void {
    this.options.onConsoleLine?.(text);
  }
}
