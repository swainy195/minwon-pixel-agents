# Implementation Changes

## 2026-06-28

Implemented the first internal API-backed agent MVP from `PLAN.md`.

### OpenRouter Update

- Standalone CLI now loads `.env` from the workspace before reading Pixel Agents config.
- Internal agents default to OpenRouter:
  - base URL: `https://openrouter.ai/api/v1`
  - model: `google/gemma-4-31b-it`
  - API key env var: `OPENROUTER_API_KEY`
- OpenRouter requests include `HTTP-Referer` and `X-Title` headers when using an OpenRouter base URL.
- Startup sync writes the OpenRouter/Gemma internal model settings into `~/.pixel-agents/config.json`.
- `.env.example` now documents the OpenRouter variables.

### Added

- `server/src/internal/modelProvider.ts`
  - OpenAI-compatible streaming chat provider using the built-in `fetch` API.
  - Reads API key from the configured environment variable instead of storing secrets.
- `server/src/internal/agentEngine.ts`
  - Creates internal agents without Claude Code, hooks, or JSONL discovery.
  - Stores internal session logs under `~/.pixel-agents/sessions/`.
  - Broadcasts existing Pixel Agents UI messages so characters spawn, think, show token usage, and return to waiting.
  - Supports stopping/removing internal agents.
- `server/__tests__/internalAgentEngine.test.ts`
  - Verifies internal agents are created without Claude state.
  - Verifies streamed model responses produce the existing UI broadcast sequence.
- Standalone terminal control console:
  - `/new [path]`
  - `/agent <id> <message>`
  - `/stop <id>`
  - `/status`
  - `/help`

### Changed

- Standalone WebSocket `launchAgent` now creates an internal API-backed agent when the internal engine is available.
- Standalone browser mode now shows the `+ Agent` button.
- Default `hooksEnabled` is now `false`, making Claude hook/JSONL behavior opt-in instead of default.
- Standalone CLI only scans Claude session directories when hooks are enabled.
- Provider capabilities now include internal tool names alongside Claude tool names.
- Config persistence now includes `internalModel` settings:
  - provider
  - baseUrl
  - model
  - apiKeyEnv
  - defaultSystemPrompt
  - temperature
  - maxTokens
  - toolPermissionMode
- `.env.example` now documents OpenAI-compatible environment variables.
- `core/src/provider.ts` now includes minimal model/internal agent provider type definitions.

### Preserved

- Existing Claude provider files and VS Code Claude terminal launch flow remain in place as legacy behavior.
- Existing webview rendering and transport messages are reused instead of introducing a new UI protocol.

### Not Yet Implemented

- Model tool calling and filesystem/shell tools.
- Webview settings UI for editing `internalModel`.
- VS Code Pseudoterminal input console.
- Internal multi-agent/team message tools.

### Verification

- Passed: `npm run check-types`
- Passed: `npm run lint`
- Passed: `npx vitest run server/__tests__/internalAgentEngine.test.ts`
- Passed: `npm run test:webview`
- Full `npm run test` currently fails in server tests on this Windows workspace:
  - `fileStateAdapter.test.ts` and `migrateVsCodeState.test.ts` read real Windows home state because the tests set `HOME` but not `USERPROFILE`.
  - `mockClaudeRunner.test.ts` has several 10s timeouts unrelated to the internal API runtime path.
