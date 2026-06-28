import type { InternalModelSettings } from '../configPersistence.js';

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ModelStreamCallbacks {
  onText?: (text: string) => void;
  signal?: AbortSignal;
}

export interface ModelResponse {
  content: string;
  inputTokens: number;
  outputTokens: number;
}

interface OpenAIStreamChoice {
  delta?: { content?: string };
  finish_reason?: string | null;
}

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
}

interface OpenAIChunk {
  choices?: OpenAIStreamChoice[];
  usage?: OpenAIUsage;
}

export class OpenAICompatibleModelProvider {
  constructor(private readonly settings: InternalModelSettings) {}

  async streamChat(
    messages: ModelMessage[],
    callbacks: ModelStreamCallbacks = {},
  ): Promise<ModelResponse> {
    const apiKey = process.env[this.settings.apiKeyEnv];
    if (!apiKey) {
      throw new Error(
        `Missing API key. Set ${this.settings.apiKeyEnv} or update internalModel.apiKeyEnv in ~/.pixel-agents/config.json.`,
      );
    }

    const headers: Record<string, string> = {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    };
    if (this.settings.baseUrl.includes('openrouter.ai')) {
      headers['HTTP-Referer'] = process.env['OPENROUTER_HTTP_REFERER'] ?? 'http://localhost';
      headers['X-Title'] = process.env['OPENROUTER_APP_TITLE'] ?? 'Pixel Agents';
    }

    const response = await fetch(`${this.settings.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.settings.model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        temperature: this.settings.temperature,
        max_tokens: this.settings.maxTokens,
      }),
      signal: callbacks.signal,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(
        `Model request failed (${response.status} ${response.statusText})${body ? `: ${body}` : ''}`,
      );
    }

    if (!response.body) {
      throw new Error('Model response did not include a readable stream.');
    }

    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let buffer = '';
    let content = '';
    let inputTokens = 0;
    let outputTokens = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice('data:'.length).trim();
        if (!data || data === '[DONE]') continue;

        let chunk: OpenAIChunk;
        try {
          chunk = JSON.parse(data) as OpenAIChunk;
        } catch {
          continue;
        }

        const usage = chunk.usage;
        if (usage) {
          inputTokens = usage.prompt_tokens ?? usage.input_tokens ?? inputTokens;
          outputTokens = usage.completion_tokens ?? usage.output_tokens ?? outputTokens;
        }

        const text = chunk.choices?.[0]?.delta?.content;
        if (text) {
          content += text;
          callbacks.onText?.(text);
        }
      }
    }

    return { content, inputTokens, outputTokens };
  }
}
