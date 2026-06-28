# Pixel Agents: AI CLI 의존 제거 및 API 기반 에이전트 런타임 전환 계획

## 목표

현재 Pixel Agents는 Claude Code CLI가 만든 hook/JSONL 이벤트를 관찰해서 픽셀 캐릭터 상태를 갱신한다. 목표는 Claude Code 같은 외부 AI CLI 없이 Pixel Agents 자체가 에이전트를 실행하고, 각 에이전트에 사용자가 지정한 모델 API를 붙여 움직이게 만드는 것이다.

최종 형태는 다음과 같다.

- Claude Code CLI가 없어도 실행된다.
- 에이전트마다 provider/model/API key/system prompt/tool policy를 설정할 수 있다.
- `+ Agent`를 누르면 Pixel Agents가 자체 에이전트 세션을 만든다.
- 에이전트 실행 로그와 입력은 하나의 터미널 창에서 확인하고 제어한다.
- 기존 픽셀 오피스 UI, 캐릭터 이동, 도구 사용 애니메이션, 대기/완료 상태는 유지한다.
- Claude hook/JSONL 지원은 초기에는 호환 레이어로 남기고, 기본 실행 경로는 internal API runtime으로 전환한다.

## 현재 구조 요약

- `core/src/provider.ts`
  - 현재 `HookProvider`가 중심 추상화다.
  - Claude hook payload를 공통 `AgentEvent`로 정규화하는 역할을 한다.
- `server/src/agentRuntime.ts`
  - `AgentStateStore`, hook event handler, file watcher, session scan, agent removal을 묶는 공유 런타임이다.
  - Claude JSONL 파일과 hook 이벤트 전제가 강하다.
- `server/src/providers/hook/claude/claude.ts`
  - Claude Code 실행 명령, session dir, hook 설치, tool status formatting이 모두 들어 있다.
- `adapters/vscode/agentManager.ts`
  - VS Code 터미널을 만들고 `claude --session-id ...`를 실행한다.
  - 이후 `~/.claude/projects/.../*.jsonl` 파일 생성을 기다려 에이전트 상태를 추적한다.
- `server/src/cli.ts`
  - standalone Fastify server를 띄우지만, 현재는 Claude 외부 세션 스캔/hook 설치가 핵심이다.
- `webview-ui/`
  - 이미 transport-agnostic React/canvas UI라서, 서버가 같은 메시지를 보내면 큰 변경 없이 재사용 가능하다.

## 설계 방향

### 1. Provider를 두 계층으로 분리

현재 `HookProvider`는 "외부 CLI 관찰자"에 가깝다. API 기반 에이전트를 위해 다음 계층을 추가한다.

- `ModelProvider`
  - OpenAI-compatible, Anthropic, Gemini, local OpenAI-compatible 서버 등을 감싼다.
  - 역할: chat/response streaming, token usage, tool call 요청/결과 표준화.
- `AgentProvider` 또는 `AgentEngine`
  - 모델 응답 루프, system prompt, memory/session, tool execution, permission policy를 관리한다.
  - 역할: 모델 이벤트를 기존 `AgentEvent`로 변환해서 UI와 runtime에 전달.
- 기존 `HookProvider`
  - Claude Code 관찰용 legacy provider로 유지한다.
  - 나중에 제거 가능하도록 `ExternalCliProvider` 같은 이름으로 재분류한다.

### 2. Internal Agent Runtime 추가

새 런타임은 Claude 프로세스와 JSONL 파일을 기다리지 않는다.

- `server/src/internal/agentEngine.ts`
  - 에이전트별 실행 루프를 가진다.
  - model provider 호출, tool call dispatch, cancellation, turn lifecycle을 관리한다.
- `server/src/internal/modelProviders/`
  - `openaiCompatible.ts`부터 시작한다.
  - base URL, model, API key env name을 설정으로 받는다.
- `server/src/internal/tools/`
  - 초기 도구는 최소 세트로 시작한다.
  - 파일 읽기, 파일 검색, shell command 실행은 위험도가 있으므로 permission policy를 먼저 둔다.
- `server/src/internal/sessionStore.ts`
  - JSONL에 의존하지 않는 자체 session log를 저장한다.
  - 위치 후보: `~/.pixel-agents/sessions/<sessionId>.jsonl`.

### 3. 기존 UI 이벤트와 호환

새 engine은 내부 이벤트를 기존 `AgentEvent`로 내보낸다.

- 모델 응답 시작: typing 상태
- tool call 시작: `toolStart`
- tool call 종료: `toolEnd`
- 모델 응답 완료: `turnEnd`
- 사용자 승인 필요: `permissionRequest`
- token usage: 기존 `agentTokenUsage` 메시지 재사용

이렇게 하면 `webview-ui`의 캐릭터 렌더링, 상태 표시, 사운드, 좌석 배치 로직을 대부분 그대로 쓸 수 있다.

### 4. 단일 터미널 창의 역할

터미널은 "Claude CLI 실행 공간"이 아니라 "Pixel Agents control console"이 된다.

권장 방식:

- VS Code extension 모드
  - 처음 internal agent를 만들 때 `Pixel Agents Console` 터미널 하나를 생성한다.
  - 에이전트별 로그를 `[agent-1]`, `[agent-2]` prefix로 출력한다.
  - 사용자는 터미널에서 명령을 입력할 수 있다.
- Standalone CLI 모드
  - `npx pixel-agents`가 실행 중인 터미널을 control console로 사용한다.
  - 브라우저 UI는 WebSocket으로 상태를 받는다.

초기 MVP에서는 터미널 입력 파싱을 단순화한다.

- `/agent <id> <message>`: 특정 에이전트에게 메시지 전달
- `/broadcast <message>`: 모든 idle 에이전트에게 메시지 전달
- `/pause <id>` / `/resume <id>` / `/stop <id>`
- `/status`

VS Code 터미널에서 프로그램 stdin을 직접 붙잡는 것은 일반 extension terminal API만으로 제약이 있으므로, MVP는 다음 중 하나를 선택한다.

- standalone 우선: 현재 CLI 터미널을 interactive console로 사용
- VS Code는 Webview 입력 UI를 먼저 제공하고, 터미널은 로그 출력 중심으로 시작
- 추후 Pseudoterminal API로 `Pixel Agents Console`을 구현해서 VS Code 안에서도 입력을 받는다.

## 구현 단계

### Phase 0. 기준선 정리

- 현재 Claude 전용 명칭과 의존 지점을 목록화한다.
- `HookProvider`가 실제로 필요한 곳과 Claude-only helper가 섞인 곳을 분리한다.
- 현재 테스트를 실행해 기준선을 잡는다.

완료 기준:

- Claude-specific import map 작성
- `npm run test:server`, `npm run test:webview` 기준 결과 확인

### Phase 1. Provider/Agent 타입 확장

- `core/src/provider.ts`에 `AgentEvent`는 유지한다.
- 새 타입을 추가한다.
  - `ModelProviderConfig`
  - `ModelProvider`
  - `InternalAgentConfig`
  - `AgentRuntimeProvider`
- `HookProvider`는 legacy external provider로 분리하거나 이름은 유지하되 registry에서 종류를 구분한다.
- provider capabilities 메시지가 Claude provider 하나만 보지 않도록 바꾼다.

완료 기준:

- Claude provider 동작 변화 없음
- internal provider를 등록할 수 있는 타입/registry 존재

### Phase 2. 설정 저장 구조 추가

- `~/.pixel-agents/config.json` 또는 기존 `configPersistence.ts`에 모델 설정을 추가한다.
- `.env.example`에 API key 예시를 추가한다.
- 저장 필드:
  - provider: `openai-compatible`
  - baseUrl
  - model
  - apiKeyEnv
  - defaultSystemPrompt
  - temperature/maxTokens
  - toolPermissionMode: `ask` | `auto-safe` | `disabled`
- API key 원문은 가능하면 파일에 저장하지 않고 env var 이름만 저장한다.

완료 기준:

- 설정 read/write 테스트 추가
- secret이 persisted state에 들어가지 않음

### Phase 3. Internal Agent Engine MVP

- `InternalAgentEngine`을 추가한다.
- 에이전트 생성 시 `AgentStateStore`에 `hooksOnly: true`, `providerId: 'internal'` 형태로 등록한다.
- 모델 호출은 OpenAI-compatible streaming부터 구현한다.
- tool call이 없어도 기본 대화/작업 지시를 수행할 수 있게 한다.
- 모델 stream 시작/종료를 기존 상태 메시지로 broadcast한다.

완료 기준:

- Claude CLI 없이 에이전트가 생성된다.
- 모델 응답 중 캐릭터가 typing 상태가 된다.
- turn 종료 시 done/waiting 상태가 표시된다.

### Phase 4. Control Console

- standalone CLI에서 stdin 명령 루프를 추가한다.
- console output formatter를 만든다.
- 기본 명령:
  - `/agent <id> <message>`
  - `/stop <id>`
  - `/status`
  - `/help`
- VS Code 모드는 우선 `Pixel Agents Console` 터미널에 로그를 출력한다.
- VS Code 입력은 Pseudoterminal 구현 전까지 webview command input 또는 command palette로 처리한다.

완료 기준:

- 하나의 터미널에서 여러 에이전트 로그를 볼 수 있다.
- standalone에서 터미널 입력으로 에이전트에게 메시지를 보낼 수 있다.

### Phase 5. Tool Execution

- 내부 tool abstraction을 만든다.
- 초기 도구:
  - `read_file`
  - `list_files`
  - `search_text`
  - `run_shell`
- tool 실행 전 `permissionRequest` 이벤트를 보낸다.
- 승인/거절 경로를 webview와 console 양쪽에 연결한다.
- tool status는 기존 `formatToolStatus` 패턴을 provider별 formatter로 분리한다.

완료 기준:

- 모델 tool call이 캐릭터 read/type animation으로 보인다.
- 위험한 shell command는 승인 없이는 실행되지 않는다.
- tool result가 모델 루프로 돌아간다.

### Phase 6. `+ Agent` 흐름 전환

- `launchNewTerminal`을 Claude 전용 함수로 남기고 새 `launchInternalAgent`를 만든다.
- 기본 `+ Agent`는 internal agent를 생성한다.
- 설정에서 legacy Claude mode를 켤 수 있게 한다.
- standalone browser mode에서도 `+ Agent` 버튼을 활성화한다.

완료 기준:

- 기본 사용자는 Claude Code 설치 없이 `+ Agent`를 사용할 수 있다.
- legacy Claude mode는 깨지지 않는다.

### Phase 7. 팀/멀티 에이전트 확장

- internal engine에서 agent role을 설정한다.
- 에이전트 간 메시지 도구를 추가한다.
  - `send_message(agentId, content)`
  - `spawn_agent(role, prompt)`
- Claude TeamProvider에 묶인 teammate 개념을 generic team/session 개념으로 끌어올린다.

완료 기준:

- API 기반 에이전트끼리 서로 메시지를 주고받는다.
- sub-agent/teammate 캐릭터 생성이 Claude event 없이 동작한다.

### Phase 8. 테스트와 문서

- server unit test:
  - model provider mock streaming
  - internal agent lifecycle
  - tool permission
  - console command parser
- webview test:
  - standalone에서 `+ Agent` 버튼 표시
  - internal provider capabilities 표시
- e2e:
  - mock model server로 agent 생성부터 tool call까지 검증
- README 업데이트:
  - Claude Code requirement 제거 또는 optional로 변경
  - API provider 설정 문서 추가

완료 기준:

- `npm run test` 통과
- mock provider 기반 e2e 통과
- README가 새 기본 실행 방식을 설명

## 주요 리스크와 결정 필요 사항

- VS Code 터미널 입력
  - 일반 terminal API는 외부 프로세스 stdin 제어에 한계가 있다.
  - 제대로 된 단일 터미널 콘솔을 원하면 Pseudoterminal 구현이 필요하다.
- Tool safety
  - AI가 shell/file write를 직접 실행하면 위험하다.
  - MVP는 read-only tools + 승인 기반 shell로 시작하는 것이 안전하다.
- 모델 API 표준
  - OpenAI-compatible을 1차 대상으로 잡으면 local LLM, vLLM, LiteLLM, OpenRouter 등을 함께 지원하기 쉽다.
  - provider별 tool calling 차이는 adapter에서 흡수해야 한다.
- 기존 Claude 기능 보존
  - hook/JSONL 경로는 당장 제거하지 말고 legacy mode로 격리한다.
  - 제거는 internal runtime이 안정된 뒤 별도 단계로 진행한다.

## 추천 MVP 범위

첫 구현은 다음만 목표로 잡는다.

1. Standalone CLI에서 Claude 없이 서버 실행
2. OpenAI-compatible model provider 1개
3. internal agent 생성
4. 터미널 명령 `/agent <id> <message>`
5. 모델 응답 streaming과 픽셀 캐릭터 상태 연동
6. read-only file tools 2개: `read_file`, `search_text`

이 MVP가 되면 Pixel Agents는 더 이상 "Claude Code를 시각화하는 도구"가 아니라 "자체적으로 API 모델을 붙여 에이전트를 굴리는 픽셀 오피스 런타임"이 된다.
