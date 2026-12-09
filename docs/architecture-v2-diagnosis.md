# TaskForge — Diagnóstico Arquitetural Atual & Plano de Evolução (v2)

> **Documento vivo de referência.** Consulte e atualize este documento a cada marco da evolução arquitetural para preservar decisões, estado atual, métricas e invariantes de segurança entre sessões.
>
> - **Última atualização:** 2026-12-09
> - **Base analisada:** `main` (consolidação 100% V2 concluída pós-PR #167)
> - **Versão atual do pacote:** `1.0.0-rc.1`
> - **Objetivo norteador:** Fazer o TaskForge operar com a fluidez conversacional de um agente moderno (como Antigravity / Claude Code / Codex), tendo como diferencial único a **orquestração multi-agente paralela** (Claude Code, Codex CLI, Antigravity, Ollama) com isolamento em git worktrees, verificação e review cruzado.

---

## 1. Resumo Executivo

O TaskForge já resolveu a parte mais difícil de engenharia de sistemas: **execução real multi-agente**, **isolamento por git worktree**, **adapters para CLIs heterogêneos**, **controle de quota/saúde**, **verification gate**, **review cruzado** e **delivery via merge/PR**.

Apesar disso, o uso diário quebra com frequência na **camada conversacional** (`packages/conversation`). O motivo não são bugs isolados — é **estrutural**:

1. A camada de conversa foi construída como uma **máquina de estados + cascata de regexes + classificador de enum fechado**, em vez de um **loop agêntico (LLM Coordinator + Tool Calling)**.
2. `packages/conversation/src/interactive-shell.ts` *(removido na Fase 5)* havia crescido para **6.316 linhas** gerenciando **11 estados modais paralelos**.
3. Cada novo comportamento natural pedido pelo usuário (ex.: `edit_pr`, `git init`, follow-ups em PT/EN, exceções de roteamento) exige um novo `if/else`, novo regex ou nova entrada de enum — gerando regressões recorrentes entre os estados modais.
4. Operações **read-only multi-agente** (ex.: ler especificações com 4 agentes em paralelo) estão acopladas à exigência de repositório Git + commit inicial, mesmo sem modificar arquivos.

**Conclusão:** Não precisamos jogar o projeto fora. ~65% do código (motor multi-agente, worktrees, adapters, verificação, persistência) é sólido e reaproveitável. Precisamos **substituir a camada de conversa por um Agentic Coordinator Loop com Tools**, transformando o motor do TaskForge nas ferramentas desse coordenador, e depois podar o código legado.

---

## 2. Inventário Real do Monorepo (Snapshot 2026-12-01)

Total levantado: **~55.391 linhas de TypeScript em `src/`** distribuídas em **19 pacotes/apps**.

| Pacote / App | Linhas (`src`) | Arquivos `src` | Arquivos `tests` | Papel Atual | Veredito v2 |
|---|---:|---:|---:|---|---|
| `packages/conversation` | **19.763** (36%) | 40 | 44 | REPL, shell interativa, direct mode, council, living plan, cockpit, MCP, daemon, voice, multirepo | **REFAZER camada central** (extrair/podar) |
| `packages/scheduler` | 8.910 | 21 | 49 | `DeterministicScheduler`, `RunOrchestrator`, `ExecutionTeam`, `CompletionGate`, recovery | **MANTER & SIMPLIFICAR** (virar engine invocada por tool) |
| `packages/agents` | 4.550 | 20 | 15 | Adapters reais (Claude, Codex, Agy, Ollama), detecção, quota, streaming | **MANTER** (núcleo valioso) |
| `packages/workspace` | 2.718 | 11 | 10 | `GitService`, `WorktreeManager`, análise de repo, isolamento | **MANTER** (núcleo valioso) |
| `packages/planner` | 2.624 | 6 | 10 | `SemanticPlanner`, decomposição de `TaskGraph`, validação | **SIMPLIFICAR** (coordenador planeja quando precisa) |
| `packages/persistence` | 2.324 | 17 | 3 | SQLite (`runs`, `tasks`, `assignments`, `events`, disponibilidade) | **MANTER** |
| `apps/cli` | 2.291 | 6 | 4 | Entrypoint `tf`, `setup`, `doctor`, `init` | **MANTER & ADAPTAR** |
| `packages/shared` | 2.176 | 13 | 3 | Config, tipos, intents de execução, utilitários | **MANTER & ENXUGAR** |
| `packages/telemetry` | 2.087 | 10 | 4 | Métricas, calibração de uso/tokens | **MANTER** |
| `packages/router` | 1.634 | 8 | 5 | Roteamento de agentes por tarefa/especialidade | **SIMPLIFICAR** (serviço auxiliar de seleção) |
| `packages/verification` | 1.139 | 5 | 8 | Build/test/lint gates pós-execução | **MANTER** |
| `packages/execution` | 1.141 | 6 | 1 | `ProcessRunner`, spawn seguro, timeouts, abort | **MANTER** |
| `packages/integration` | 1.097 | 5 | 4 | `DeliveryService`, merge, PR, undo | **MANTER** |
| `packages/operator` | 663 | 2 | 1 | Parser determinístico de intents por regex | **APOSENTAR** (substituído pelo Coordinator) |
| `packages/collaboration` | 585 | 6 | 1 | Regras de colaboração multi-agente | **AVALIAR / INCORPORAR** ao scheduler |
| `packages/negotiation` | 536 | 2 | 2 | Negociação de contratos de tarefa | **AVALIAR / ENXUGAR** |
| `packages/plugins` | 473 | 5 | 1 | Sistema de plugins | **MANTER** (opcional) |
| `packages/core` | 446 | 5 | 1 | Tipos base / abstrações centrais | **MANTER** |
| `packages/git-workflow` | 234 | 10 | 4 | Helpers de workflow Git | **CONSOLIDAR** com `workspace`/`integration` |

### Maiores arquivos monolíticos hoje (focos de fragilidade)

| Arquivo | Linhas | Problema |
|---|---:|---|
| `packages/conversation/src/interactive-shell.ts` | **6.316** | God Object: UI, estado modal, roteamento, git, delivery, focus mode, living plan, council, hooks, voice, multirepo |
| `packages/scheduler/src/deterministic-scheduler.ts` | 2.617 | Complexidade alta de agendamento + recuperação + políticas misturadas |
| `packages/conversation/src/direct-agent-session.ts` | 2.252 | Runner paralelo ao scheduler (duplica conceitos de execução, memória e streaming) |
| `packages/scheduler/src/run-orchestrator.ts` | 1.380 | Acoplado ao ciclo de vida de plano/execução rígido |
| `packages/planner/src/semantic-planner.ts` | 1.355 | Muitos fallbacks heurísticos para compensar modelos fracos |
| `packages/scheduler/src/execution-team.ts` | 1.295 | Gerenciamento de equipe dentro de cada tarefa |
| `packages/conversation/src/debate-council.ts` | 1.080 | Terceiro motor de execução paralelo dentro de `conversation` |
| `packages/agents/src/base-cli-adapter.ts` | 1.046 | Base necessária dos CLIs (razoável, mas merece revisão de boundary) |

---

## 3. Causas Raiz dos Bugs Recorrentes

### Causa Raiz 1 — Conversa implementada como cascata de Regex + Enum Fechado
Hoje, cada entrada do usuário em `handleInput()` atravessa **mais de 12 interceptadores sequenciais**:
1. 7 blocos de resposta a estados `pending*`
2. Slash commands ad-hoc (`/exit`, `/clean`, `/compact`, `/voice`, `/multirepo`, `/blueprint`, `/council`, `/back`, `/focus`, `/cancel`, `/raw`, `/inspect`, etc.)
3. `parseGitHubAutopilotCommand` (regex)
4. `parseNaturalMemoryCapture` (regex)
5. `parseCouncilCommand` (regex)
6. `parseDirectRouteCommand` (`!cmd`, `@agent`, `/use`, `/model`)
7. `parseDirectGitIntent` (regex)
8. `parseNaturalConfigChange` (regex)
9. `OperatorAgent.parseIntent` (regex)
10. `ConversationalIntentClassifier` (LLM classificando em **enum fechado** de 12 valores)
11. `decideAutoDispatch` (heurística direct vs. orchestrated)
12. `SemanticPlanner` → `Negotiator` → `Router` → `Orchestrator`

**Evidência histórica (últimos PRs):**
- **PR #147 / #148:** Adicionado classificador AI para tentar cobrir frases naturais PT/EN.
- **PR #149:** Prompt pedindo mudança de código + PR caiu erroneamente em `open_pr`; precisou adicionar guard `asksForCodeChanges`.
- **PR #153:** Pedir para editar título/corpo de PR não existia no enum; precisou criar `edit_pr` manualmente.
- **2026-12-01 (hoje):** Pedir `"você pode rodar o git init nesse projeto"` não existia no regex + `currentGraph` ficou preso → loop infinito de `✦ Revised Plan`.

**Diagnóstico:** Qualquer sistema conversacional baseado em enum fechado de intenções vai quebrar perpetuamente na cauda longa de comandos humanos reais.

---

### Causa Raiz 2 — 11 Estados Modais Concorrentes no `InteractiveShell`
`InteractiveShell` mantém simultaneamente:
1. `conversationState` (`IDLE | PLANNING | AWAITING_PLAN_APPROVAL | EXECUTING | DELIVERY_READY`)
2. `currentGraph`
3. `focusedRun`
4. `focusedAssignmentId`
5. `pendingDirectGitAction`
6. `pendingOrchestratedDelivery`
7. `pendingGitHubAction`
8. `pendingCouncilDecision`
9. `pendingLivingPlan`
10. `pendingPipelineFollowUp`
11. `pendingCompetitiveEdit`

Como esses estados são campos soltos e independentes (em vez de uma única máquina de estados tipada / discriminada), qualquer `return` antecipado que esqueça de limpar um deles (como ocorreu no `approve_plan` ao detectar `not a git repository`) deixa o REPL preso em um estado invisível ao usuário.

---

### Causa Raiz 3 — Acoplamento Incorreto entre Leitura Multi-Agente e Git Worktree
- Git worktree existe para **evitar conflito de escrita** quando múltiplos agentes editam código ao mesmo tempo e para permitir **review + merge/PR limpo**.
- Porém, hoje o pipeline orquestrado exige repositório Git e commit inicial **até para tarefas 100% read-only** (ler documentação, analisar specs, auditar arquitetura em uma pasta nova).
- Resultado: o usuário não consegue usar o maior poder do TaskForge (distribuir leitura/análise entre vários agentes) em pastas novas ou repositórios sem primeiro commit.

---

### Causa Raiz 4 — Três Motores de Execução Paralelos Competindo Entre Si
Atualmente existem **3 fluxos distintos** para rodar agentes, com memórias, telemetrias e UX diferentes:
1. **Orchestrated Pipeline** (`RunOrchestrator` + `DeterministicScheduler` + worktrees)
2. **Direct Mode** (`DirectAgentRunner` em `direct-agent-session.ts`, 2.252 linhas)
3. **Debate Council** (`DebateCouncilRunner` em `debate-council.ts`, 1.080 linhas)

Isso obriga a manter pontes frágeis de carry-over de contexto entre modos (`resolveDirectModePriorContext`, `pendingCouncilDecision`, `pendingLivingPlan`, `focusedRun`).

---

### Causa Raiz 5 — Acúmulo de Features ("Waves A–M") Sem Isolamento de Fronteira
Features como Web Cockpit (`tf ui`), MCP server, Voice input, Daemon scheduler, Multi-repo, GitHub autopilot e Living Plan foram acopladas diretamente ao `InteractiveShell` em vez de consumir uma **API/Kernel enxuto** do TaskForge. Isso aumentou drasticamente o raio de impacto de qualquer alteração.

---

## 4. Arquitetura-Alvo: TaskForge v2 (Agentic Coordinator + Multi-Agent Engine)

Princípio central (já alinhado ao `CLAUDE.md`):
> **O modelo (Coordenador) raciocina e propõe chamadas de ferramentas; código determinístico controla permissões, aprovações humanas, processos, estado Git e verificação.**

```mermaid
flowchart TD
    User["Usuário (Terminal REPL / CLI)"] --> UI["Camada 1: Thin REPL & Streaming UI\n(I/O, Ctrl+C, 1 prompt de confirmação, !cmd, /slash)"]
    UI --> Brain["Camada 2: Agentic Coordinator Loop\n(Histórico real + LLM Tool Calling\nEstado único: IDLE | THINKING | AWAITING_APPROVAL | RUNNING)"]
    Brain --> Gate["Policy & Approval Gate (Determinístico)\nread = auto | write/shell/worktree = 1 confirmação uniforme"]

    Gate --> LocalTools["Tools Locais Rápidas\nread_file, list_dir, search_code\nwrite_file, run_shell, git_inspect"]
    Gate --> ReadOnlySwarm["Tool: run_readonly_agents\nN agentes paralelos (Claude/Codex/Agy/Ollama)\nSEM exigir Git"]
    Gate --> WorktreeEngine["Tool: run_worktree_tasks\nMotor atual do TaskForge:\nWorktreeManager + Scheduler + Verification + Cross-Review"]
    Gate --> DeliveryTools["Tool: deliver_work\nDeliveryService: diff, apply, commit, PR, edit-PR, undo"]

    ReadOnlySwarm --> Adapters["packages/agents\n(Claude, Codex, Antigravity, Ollama)"]
    WorktreeEngine --> Adapters
    WorktreeEngine --> Workspace["packages/workspace + verification + persistence"]
    DeliveryTools --> Workspace
```

### Pilares da Arquitetura v2

1. **Um único Loop Agêntico Coordenador (`CoordinatorAgent`)**:
   - Mantém o histórico real da conversa (com compactação automática quando crescer).
   - Recebe o contexto real do ambiente (diretório atual, se é repo Git ou não, branch, agentes prontos, runs ativas) no system prompt a cada turno.
   - Decide livremente se responde direto, lê arquivos, roda um comando, consulta status do Git, dispara 4 agentes de leitura ou dispara uma equipe em worktrees isolados.
   - **Zero regex para intenções naturais. Zero enum fechado de ações.**

2. **Um único Modelo de Estado na Shell (União Discriminada)**:
   - Em vez de 11 campos `pending*`, a sessão tem **1 único campo tipado** `sessionState`:
     - `{ kind: 'idle' }`
     - `{ kind: 'thinking'; abort: AbortController }`
     - `{ kind: 'awaiting_approval'; request: ToolApprovalRequest }`
     - `{ kind: 'running_workers'; runId: string; abort: AbortController }`
   - Se o usuário recusar ou digitar outra coisa durante `awaiting_approval`, o pedido de aprovação é encerrado de forma explícita e a nova mensagem volta naturalmente para o Coordenador. **Impossível ficar preso em loop de `Revised Plan`.**

3. **Catálogo Enxuto e Componível de Tools (~10–12 tools)**:

| Categoria | Tool | Risco / Política | Exige Git? |
|---|---|---|---|
| Inspeção local | `list_dir`, `read_file`, `search_files` | `read` (auto) | Não |
| Inspeção Git/Env | `git_inspect` (`status`, `diff`, `log`, `branches`), `list_agents`, `list_runs` | `read` (auto) | Não (informa se não é repo) |
| Execução local | `run_shell` | `confirm` (com guarda anti-`git init` em pasta pai de múltiplos repos) | Não |
| Edição pontual | `edit_file` / `write_file` | `confirm` (ou checkpoint `/undo` automático) | Não |
| **Multi-agente leitura** | `dispatch_readonly_agents` (escolhe agentes, distribuição e prompts) | `read` (auto; opcional confirmar se > N agentes/custo) | **Não** |
| **Multi-agente escrita** | `dispatch_worktree_tasks` (DAG de tarefas, agentes, escopos, review cruzado, verify) | `confirm` (mostra plano conciso + estimativa + agentes) | Sim (Git + commit base) |
| Controle de execução | `inspect_workers`, `cancel_worker` | `read` / `confirm` | Conforme run |
| Entrega | `deliver_work` (`diff`, `apply`, `commit`, `open_pr`, `edit_pr`, `discard`, `undo`) | `read` (`diff`) / `confirm` (mutação/rede) | Sim |

4. **Reaproveitamento Máximo do Motor Existente**:
   - `dispatch_worktree_tasks` chama o motor real já testado (`packages/scheduler`, `packages/workspace`, `packages/verification`, `packages/agents`, `packages/persistence`).
   - `dispatch_readonly_agents` chama diretamente os adapters em `packages/agents` com paralelismo controlado e agregação de respostas, **sem criar worktrees nem exigir `.git`**.
   - `deliver_work` chama `packages/integration` (`DeliveryService`).
   - Slash commands determinísticos continuam existindo apenas como atalhos diretos de operador (`/help`, `/agents`, `/tasks`, `/runs`, `/model`, `/undo`, `/clear`, `/exit`, `!cmd`).

5. **Separação clara do que é Core vs. Opcional**:
   - Core v2: REPL fina + Coordinator Loop + Policy Gate + ~10 Tools + Multi-Agent Engine.
   - Opcionais/Plugáveis (fora da shell central): Web Cockpit (`tf ui`), MCP server, Voice, Daemon, Debate Council (que vira apenas um padrão de uso ou tool opcional), Living Plan (arquivo `.taskforge/plan.md` lido/escrito via tools normais!).

---

## 5. Decisões Arquiteturais Fechadas (ADRs — Alinhadas em 2026-12-01)

| # | Tema | Decisão Fechada |
|---|---|---|
| **ADR-1** | **Cérebro do Coordenador** | **OpenAI** como provider principal padrão via interface única `CoordinatorModelClient` (já configurado no ambiente), com suporte nativo também a **Gemini** na mesma abstração. |
| **ADR-2** | **Fallback sem API Key HTTP** | Cadeia automática `OpenAI → Gemini → Ollama local → CLI autenticado` (`claude` / `codex` / `agy`). |
| **ADR-3** | **Política de Confirmação (Policy Gate)** | **Leitura automática** (zero atrito, inclusive fora de repo Git); **1 confirmação uniforme** para shell mutável, worktrees e commit/PR, com opção **"permitir na sessão"** por categoria de risco. Guarda determinística permanente contra `git init` em pasta pai contendo sub-repositórios Git. |
| **ADR-4** | **Estratégia de Migração** | **Substituir o REPL padrão diretamente pela v2** desde a primeira entrega funcional (evitando manter dois mundos paralelos); podar o legado logo após o cutover. |
| **ADR-5** | **Waves E–M & Continuidade** | Manter **Web Cockpit (`tf ui`)** e **MCP Server** como módulos desacoplados fora da shell; simplificar/podar `voice`, `daemon` e parsers de regex legados; referenciar este documento no `CLAUDE.md` para preservação contínua de estado entre sessões. |

---

## 6. Plano de Evolução Faseado (Roadmap Vivo)

| Fase | Escopo | Critério de Pronto (DoD) | Status |
|---|---|---|---|
| **Fase 0** | Diagnóstico arquitetural + fix imediato do bloqueio `not-a-repository` / loop `Revised Plan` + fechamento das ADRs 1–5 + ponteiro no `CLAUDE.md` | Documento vivo criado e atualizado em `docs/architecture-v2-diagnosis.md`; `CLAUDE.md` apontando para o documento; testes e build verdes | **CONCLUÍDA** |
| **Fase 1** | **Núcleo do Coordinator Loop**: `CoordinatorAgent`, `PolicyGate` (com "permitir na sessão"), estado único discriminado (`ShellSessionState`), `CoordinatorModelClient` (**Gemini** principal + **OpenAI** + **Ollama** + **CLI autenticado** fallback via `AutoCoordinatorClient`) + config `coordinator.*` em `@taskforge/shared` | Loop multi-turn com tool calling + confirmação única funcionando em testes de integração (`v2-agentic-coordinator.test.ts`) | **CONCLUÍDA** |
| **Fase 2** | **Tools Locais + Multi-Agente Read-Only sem Git**: `list_dir`, `read_file`, `search_files`, `write_file`, `run_shell`, `git_inspect`, `list_agents`, `dispatch_readonly_agents` | Cenário real do `interviewer` (ler 4 specs em paralelo com Antigravity + Codex sem repo Git; rodar `git init` sob confirmação com guarda anti-pasta-pai) verificado de ponta a ponta | **CONCLUÍDA** |
| **Fase 3** | **Integração do Motor Worktree + Delivery como Tools**: `dispatch_worktree_tasks`, `list_runs`, `inspect_run`, `deliver_work` (`diff`, `apply`, `open_pr`, `edit_pr`, `inspect_pr`, `commit`, `discard`, `undo`) | Execução real em worktree isolado + `list_runs` + `inspect_run` + `deliver_work` (`diff`, `apply`) + `/undo` verificados de ponta a ponta | **CONCLUÍDA** |
| **Fase 4** | **Cutover Direto da REPL Padrão (`tf`)**: `AgenticShell` (`packages/conversation/src/v2/agentic-shell.ts`, 624 linhas) assumindo o comando padrão `tf` em `apps/cli/src/cli.ts` (com `--legacy` temporário de contingência) | `tf` inicia direto na v2; smoke test real do binário compilado, build, typecheck, lint e suíte completa verdes | **CONCLUÍDA** |
| **Fase 5** | **Poda do Legado & Desacoplamento Inicial**: remover `interactive-shell.ts` (6.3k linhas) e módulos v1 obsoletos (`voice`, `daemon`, `debate-council`, `direct-agent-*`, `shell-formatters`, etc.); migrar `TaskForgeClient` / `tf ui` / `tf health` para a shell v2 | Redução drástica de código em `packages/conversation`, suíte completa verde, docs atualizados | **CONCLUÍDA** |
| **Fase 6** | **Consolidação 100% V2 (`AgentSession` + Code Graph + Work Memory + Poda Final)**: runtime headless `AgentSession` + `SessionStore` + modos `plan`/`code`; `code_graph_query` + `Work Memory` endurecido; migração integral de SDK/MCP/Web Cockpit para `AgentSession`; remoção definitiva de `@taskforge/operator` e resíduos v1; streaming Gemini/Ollama + `/undo local` | Zero módulos conversacionais v1 restantes, todas as superfícies sobre `AgentSession`, suíte completa verde | **CONCLUÍDA** |

---

## 7. Diário de Evolução (Estado Atual)

### 2026-12-09 — Fase 6 concluída: Consolidação 100% V2 sobre `AgentSession`, Code Graph, Work Memory & Streaming Multi-Provider (PRs #160–#167)
- **Runtime headless unificado (`AgentSession` + `SessionStore`) e modos `plan` / `code` (PRs #160, #161):**
  - `AgentSession` (`packages/conversation/src/v2/agent-session.ts`) assume ciclo de vida, modos `plan`/`code` impostos na fronteira de tools (`PolicyGate`), planos duráveis (`update_plan`), aprovações, cancelamento e eventos tipados.
  - `SessionStore` (`packages/conversation/src/v2/session-store.ts`) persiste snapshots versionados em `.taskforge/sessions/` com lock exclusivo curto, revisão monotônica, claim de processo/host vivo e reconciliação sem replay de tools interrompidas (`/sessions`, `/new`, `/resume`, `/fork`, `tf --resume`, `tf --plan`).
  - `GitService.ensureLocalExclude()` endurecido com `--no-pager -c core.fsmonitor=false` para nunca acionar hooks configurados pelo repositório durante inspeções read-only.
- **Code Graph nativo em SQLite + Work Memory endurecido (PR #162, spec em `docs/spec-v2-code-graph-and-work-memory.md`):**
  - `RepositoryIndexer` enriquecido com resolução de reexports/barrels (`export * from`, `export { ... } from`), arestas tipadas (`import` vs. `reexport`), impacto reverso transitivo (`affectedFiles`), menor caminho (`findDependencyPath`), descoberta de arquivos não rastreados e `suggestDisjointScopes`.
  - Tool V2 `code_graph_query` (`search | file | affected | path`) com orçamento estrito de 2.400 caracteres e coexistência passiva com artefatos locais do Graphify.
  - Work Memory (`.taskforge/memory.md`) exposto via `read_project_memory`, `record_project_memory` (bloqueado em `plan`, `confirm` em `code`) e `/memory` (`list | add | remove | clear`), com escrita atômica sob lock, sanitização anti-prompt-injection e tetos rígidos (280 chars/item, 50 itens, 16 KiB em disco, 1.600 chars no prompt).
- **Migração integral de SDK, MCP e Web Cockpit + Poda Final do Legado V1 (PRs #163, #164, #167):**
  - `TaskForgeClient` (`sdk.ts`), `TaskForgeMcpServer` (`mcp-server.ts` com 7 tools V2: `taskforge_status`, `taskforge_sessions`, `taskforge_plan`, `taskforge_code_graph`, `taskforge_memory`, `taskforge_runs`, `taskforge_ask`) e `LocalWebCockpitServer` (`local-web-cockpit.ts` com push SSE imediato via `session.subscribe`) migrados diretamente para `AgentSession`.
  - Removidos definitivamente o pacote `packages/operator` (`@taskforge/operator`), `living-plan.ts`, `direct-telemetry.ts`, `specialty-router.ts`, `multi-repo.ts` e os guias legados `docs/direct-mode-and-workflows.md` e `docs/living-plan-and-waves.md`.
- **Streaming incremental Multi-Provider + Undo Local de `write_file` + Hardening (PRs #165, #166, #167):**
  - `GeminiCoordinatorClient` (SSE `streamGenerateContent?alt=sse` preservando `thoughtSignature`) e `OllamaCoordinatorClient` (NDJSON `/api/chat`) agora fazem streaming incremental de texto ao lado do OpenAI.
  - Checkpoints locais hash-guarded em `.taskforge/local-edits/` para `write_file` preservando permissões POSIX do arquivo e integrados ao `/undo` (`/undo local` e `/undo run`).
  - Upgrade para Zod 4 e atualização de overrides de segurança no `pnpm-lock.yaml`.
- **Verificação:** `pnpm build`, `pnpm typecheck`, `pnpm lint` (`--max-warnings 0`), `pnpm test` (`156/156` arquivos, `1.178 passed | 3 skipped`) e `tf selftest --fake --yes` todos verdes.

### 2026-12-02 — Fase 5 concluída: Poda do Legado & Desacoplamento Final (~25k linhas removidas)
- **Poda definitiva da shell v1 e módulos descontinuados (22 arquivos-fonte em `packages/conversation/src/`):**
  - Removidos `interactive-shell.ts` (6.316 linhas), `direct-agent-session.ts`, `debate-council.ts`, `conversational-intent-classifier.ts`, `direct-agent-router.ts`, `direct-git-actions.ts`, `direct-checkpoint.ts`, `shell-formatters.ts`, `control-plane-supervisor.ts`, `cockpit-panels.ts`, `daemon-scheduler.ts`, `background-jobs.ts`, `focused-run-advisor.ts`, `focused-run-resolver.ts`, `github-autopilot.ts`, `lifecycle-hooks.ts`, `problem-size-router.ts`, `project-skills.ts`, `run-focus.ts`, `smart-auto-dispatcher.ts`, `smart-delivery.ts` e `voice-input.ts`, junto com 40 suítes de testes exclusivamente ligadas ao legado v1.
  - Removida a dependência obsoleta de `@taskforge/operator` em `packages/conversation/package.json` e `packages/conversation/tsconfig.json`.
  - Removidos comandos/flags legados do CLI (`--legacy`, `tf daemon`, `tf schedule`) em `apps/cli/src/cli.ts`.
- **Desacoplamento e migração sobre o kernel v2 (`AgenticShell`) conforme ADR-5:**
  - `TaskForgeClient` (`packages/conversation/src/sdk.ts`) migrado de `InteractiveShell` para `AgenticShell`.
  - `LocalWebCockpitServer` (`tf ui`) desacoplado de `daemon-scheduler.ts` e validado em testes de integração ao lado do `TaskForgeMcpServer` (`tf mcp serve`).
  - `AgenticShell` ganhou os comandos `/health` (usado também por `tf health`), `/dash` (via `TuiDashboard`) e `getDatabase()`, com catálogo limpo de 14 comandos em `slash-menu.ts`.
  - Testes E2E (`e2e-phases6-13`, `e2e-phases20-22`, `e2e-spec-v2`) migrados para `AgenticShell` + nova suíte `packages/conversation/tests/v2-platform-integrations.test.ts`.
- **Verificação:** `pnpm build`, `pnpm typecheck`, `pnpm lint` (`--max-warnings 0`), `pnpm test` (`138/138` arquivos, `952 passed`) e smoke test real do binário `tf` (`/health`, `/dash`, `/help`, `tf health`) todos verdes.

### 2026-12-01 — Dogfooding #3 + Economia de Tokens & OpenAI Prompt Caching na v2
- **Autocomplete de `/` + Timeout/Failover robusto:**
  - Adicionado `completeSlashCommand` (`Tab` após `/`) na `AgenticShell` e sugestões amigáveis para prefixos parciais (`/ex` -> `/exit`).
  - Timeout padrão do Coordenador elevado para `180s` (`packages/shared/src/config.ts` e `model-client.ts`), aviso explícito de failover (`onFailover`) e instrução clara no `CliFallbackCoordinatorClient` de que o host TaskForge executa `write_file`/`run_shell` mesmo quando o CLI de fallback roda em sandbox read-only.
- **Estratégia de Economia de Tokens (sem perda de qualidade):**
  1. **Prompt Caching máximo (OpenAI / Gemini):** `buildStaticSystemPrompt()` agora é **100% byte-estável** durante toda a sessão (sem timestamps, git status ou runs embutidos), combinado com `prompt_cache_key` determinístico por workspace (`taskforge-v2:<sha256-12>`). O contexto dinâmico (`[Workspace Context]`) é anexado de forma enxuta apenas nos turnos novos do usuário (e removido ao persistir `.taskforge/v2-session.json`).
  2. **Compressão inteligente de saídas antigas de tools (`buildCompressedMessages`):** saídas grandes (`> 1.000` chars) de blocos `role: 'tool'` além dos 2 mais recentes são compactadas para um resumo de ~260 chars (evitando re-faturar arquivos/diffs inteiros por 15–30 turnos seguidos), preservando saídas pequenas intactas para não quebrar o prefix cache. Limite por tool reduzido de `16k` para `10k` chars.
  3. **Tiered Coordinator Model (`/model`):** `~/.taskforge/config.yaml` ajustado para **`gpt-5.4-mini`** como padrão econômico de orquestração (~6× mais barato em input e ~9× em output que `gpt-5.4`, mantendo Codex CLI e Antigravity para geração pesada de código nos worktrees), com troca ao vivo sem reiniciar a sessão via `/model gpt-5.4` ↔ `/model gpt-5.4-mini`.
  4. **Observabilidade de custo (`/cost`) + Alertas Proativos de Sessão Longa (`session-health.ts`):**
     - Captura real de `prompt_tokens_details.cached_tokens` (OpenAI), `cachedContentTokenCount` (Gemini) e `lastInputTokens` por turno da API, mais telemetria acumulada de todos os workers (`dispatch_readonly_agents`, `dispatch_worktree_tasks`, `resume_worktree_run` via `TelemetryCollector`).
     - `SessionHealthMonitor` emite avisos automáticos e deduplicados em **ambos os lados** (`⚠ [API] Sessão ficando/muito longa` sugerindo `/compact` ou `/clear`, e `⚠ [Agentes] Sessão dos workers longa/muito longa` + alertas inline por tarefa pesada `⚠ [Agente:<id>]` sugerindo consolidar/commitar e iniciar sessão limpa). `/cost` exibe saúde, tokens, `% cache hit` e breakdown por agente para os dois lados.
  5. **Pacote 1 de Performance & Economia (Lupa v2):**
     - **`reasoning_effort: 'low'` padrão** no `OpenAICoordinatorClient` para famílias de raciocínio (`gpt-5*`/`o3*`/`o4*`) + comando `/effort [low|medium|high]` ao vivo (reduz output tokens de raciocínio e latência em 2×–3×).
     - **Compactação semântica automática (`smartCompactHistory`):** `/compact` e auto-compactação (ao atingir `70k` tokens/turno ou `maxHistoryMessages`) condensam o histórico antigo via `gpt-5.4-nano` (com fallback determinístico offline) preservando decisões/arquivos sem reler tudo.
     - **Prefix-friendly checkpoints + Delta `[Workspace Context]`:** outputs grandes (`>= 1.8k`) comprimem imediatamente, médios (`800–1.8k`) apenas em checkpoints a cada 4 blocos e pequenos ficam intactos; turnos seguintes só enviam campos alterados (`[Workspace Context Delta]`) ou zero tokens extras se nada mudou.
     - **Worker Effort Tiering:** `CodexAdapter`, `AntigravityAdapter` e `ClaudeCodeAdapter` respeitam `context.effort` / `task.metadata.effort` (`low` em `dispatch_readonly_agents` e tarefas de investigação/teste, `medium` em implementação; config explícita do usuário tem precedência).
     - **Paralelismo & Cache de Latência:** tools `read` auto-aprovadas do mesmo turno executam em paralelo via `Promise.all` (preservando ordem de `tool_call_id`), `BaseCliAdapter.detect()` cacheia `which` por 60s (chaveado por `PATH`), e `buildDynamicContext()` roda detecção/git em paralelo.
  6. **Modern Interactive Terminal UI na v2 (`terminal-ui.ts`):**
     - `AgenticShell.start()` agora usa o `V2TerminalUI` sobre `TerminalViewport` + `SlashMenu` + `file-mention-completer` em terminais interativos (alinhado ao padrão visual de Claude Code / Codex / Antigravity): viewport fixo no rodapé com scrollback superior, dropdown visual de `/` com navegação `↑/↓/Tab/Enter/Esc`, autocomplete `#file`, bracketed paste em pílulas compactas, `Shift+Enter` multiline, status bar ao vivo (branch, modelo, effort, auto, tokens, `% cache`, alerta de sessão longa) e spinner animado com cronômetro durante execução.
     - Banner com `theme.agentPill` colorido por agente, cards `theme.box` para aprovação / `/help` / `/agents` / `/cost`, progresso colorido (`formatV2ProgressLine`) e respostas formatadas com `theme.renderMarkdown`.
  7. **Smart Agent Router (`packages/router/src/smart-agent-router.ts`):**
     - Classificador determinístico de dificuldade (`trivial | low | medium | high`) + tier automático de `effort` (`low | medium | high`, escalando para `high` em rework).
     - Pontuação multi-fator com custo zero de API combinando: afinidade (`AgentFitScorer`), alinhamento dificuldade × custo/qualidade do agente, telemetria histórica (`PerformanceEngine`: `firstPassRate`, `successRate`, latência média, `reworkRate`), pressão preventiva de cota/tokens nas últimas 4h (`CostRepository.getRecentUsageByAgent` + uso vivo da sessão) e distribuição de concorrência dentro da wave.
     - Integrado no `AgentSelector`, `dispatch_worktree_tasks`, `dispatch_readonly_agents` (com linha transparente `🧭 [T1] ...` explicando cada escolha) e exibido ao vivo no `/agents`.
  8. **Runtime Polish & Global Cross-Project Quota (pós-PR #155):**
     - **Normalização de globs de diretório (`/*` → `/**`)**: `normalizeScopeGlobEntry` (`packages/planner/src/semantic-planner.ts`) e `normalizeWorktreeScopeGlob` (`tools-worktree.ts`) expandem `packages/foo/*` e `packages/foo/` para `packages/foo/**`, eliminando falsas rejeições do scope gate em arquivos aninhados.
     - **Skip de preflight duplicado**: `AgenticShell` memoriza o `headCommit` limpo já validado por testes na sessão e passa `skipPreflight: true` ao `RunOrchestrator`, evitando re-rodar o preflight inteiro no mesmo `HEAD`.
     - **Telemetria global cross-project (4h)**: `global_agent_usage` em `~/.taskforge/state.db` espelha o uso de cada worker entre repositórios distintos para o `SmartAgentRouter` proteger a cota mesmo alternando entre projetos.
     - **Live Parallel Worker Ticker + OpenAI SSE Streaming**: `V2TerminalUI` exibe os workers paralelos ativos com spinner e cronômetro individual no rodapé fixo, e `OpenAICoordinatorClient` usa `stream: true` + `stream_options: { include_usage: true }` em sessões interativas mantendo 100% do tracking de `cached_tokens`.

### 2026-12-01 — Dogfooding #1 no `/Users/edereduardo/projects/interviewer` (5 correções estruturais na v2)
- **Live config reload + upgrade de DB pós-`git init`:** `.taskforge/config.yaml` agora é recarregado ao vivo em `AgenticShell.reloadProjectConfig()` (sem precisar reiniciar `tf`), e após `git init` o banco `:memory:` faz upgrade automático para `.taskforge/taskforge.db`.
- **Continuidade entre reinícios:** histórico conversacional salvo/hidratado em `.taskforge/v2-session.json` + injeção das últimas runs e branches `taskforge/*` no system prompt + nova tool `resume_worktree_run`.
- **Bootstrap greenfield + staffing real:** `dispatch_worktree_tasks` agora detecta projetos greenfield sem manifest/comandos de verificação (evitando deadlock no T1), honra `maxParallel` / `executorAgent` / `reviewerAgent` (desabilitando agentes não pedidos naquela run) e mapeia `gemini -> agy`.
- **UX de aprovação & modo autônomo:** adicionada flag `tf -y` / `--yes` / `--auto-approve` e comando `/auto`, além de aceitar `allow .`, `/allow`, `/approve`, `/always` no prompt de confirmação.
- **Anti-alucinação no system prompt:** reforçada a regra de chamar `dispatch_readonly_agents` quando o usuário pede leitura com múltiplos agentes (sem fingir ter usado Codex/Antigravity via `read_file`).
- **Continuidade Cross-Tool (`session-continuity.ts`):**
  - Camada 1: auto-handoff em `.taskforge/handoff.md` atualizado após cada turno (com redação automática de segredos e legível por TaskForge, Antigravity, Claude Code e Codex).
  - Camada 2: tool read-only `recover_session_context` + atalho `/recover` recuperando histórico recente estritamente filtrado pelo `cwd` do projeto atual em TaskForge, `~/.claude/projects`, `~/.codex/sessions` e `~/.gemini/antigravity-cli/brain`.
- **Dogfooding #2 — Causa raiz do `Command "lint" not found` + Autonomia real + Paralelismo visível:**
  - `dispatch_worktree_tasks` agora bloqueia lançamento de worktrees com working tree sujo (explicando que worktrees nascem do `HEAD` commitado e não enxergam `package.json`/arquivos não commitados), valida `executorAgent`/`reviewerAgent` contra agentes realmente `ready` (nunca desabilitando agentes ativos por causa de um CLI `not detected`), eleva `maxParallel` corretamente e mostra contagem ao vivo de workers paralelos (`(2/4 active: T1:Codex, T2:Codex)`).
  - `git_inspect` agora aceita `branch` em `diff` e `log` (`HEAD...<branch>`), permitindo inspecionar branches `taskforge/candidate/*` corretamente.
  - `CoordinatorAgent`: adicionado **auto-nudge limitado (até 2×/turno)** no modo `tf -y` (`autoApprove`) sempre que o modelo hesita com perguntas redundantes (*"Deseja que eu faça isso?"* / *"Como prefere proceder?"*), forçando execução autônoma contínua sem ping-pong.
  - `coordinator.maxToolTurns` elevado de `12 → 35`, Staff-Engineer Playbook embutido no system prompt (recuperação automática de contexto, escrita/execução automática de testes, correção de baseline + commit antes de worktrees e auto-decomposição em 2–4 tasks paralelas com escopos disjuntos a partir de prompts naturais), suporte a modelos de raciocínio OpenAI (`gpt-5*` / `o3*` omitindo `temperature`), e Coordenador global elevado para **`gpt-5.4`**.

### 2026-12-01 — Fases 1, 2, 3 e 4 concluídas (Cutover da REPL padrão para TaskForge v2)
- **Módulos v2 implementados (`packages/conversation/src/v2/` — 3.350 linhas totais vs. 19.763 do legado):**
  - `types.ts` (134 linhas): contratos de tools, mensagens, aprovações e o **estado único discriminado** `ShellSessionState` (`idle | thinking | awaiting_approval | running_workers`).
  - `policy-gate.ts` (172 linhas): fronteira determinística de permissões (`read` automático; `confirm` com opção "sempre permitir na sessão"; bloqueio rígido contra `git init` em pastas contendo sub-repositórios Git; validação contra path traversal e acesso a `.git`).
  - `model-client.ts` (827 linhas): `OpenAICoordinatorClient` (provider principal padrão), `GeminiCoordinatorClient` (API nativa com header `x-goog-api-key`, schema uppercase e `thoughtSignature`), `OllamaCoordinatorClient`, `CliFallbackCoordinatorClient` (CLI autenticado read-only) e `AutoCoordinatorClient` (failover automático `OpenAI → Gemini → Ollama → CLI`).
  - `coordinator-agent.ts` (335 linhas): loop agêntico multi-turn com compactação de histórico, truncamento seguro de saída de tools e cancelamento limpo quando o usuário digita nova instrução durante aprovação pendente (impossibilitando loops como o antigo `Revised Plan`).
  - `tools-local.ts` (418 linhas): `list_dir`, `read_file`, `search_files`, `write_file`, `git_inspect`, `run_shell` (atualizando estado Git ao vivo após `git init`).
  - `tools-readonly-agents.ts` (308 linhas): `list_agents` e `dispatch_readonly_agents` — despacha até 8 tarefas paralelas entre Claude, Codex, Antigravity e Ollama **sem exigir repositório Git nem worktrees**.
  - `tools-worktree.ts` (524 linhas): `dispatch_worktree_tasks` (integrando `RunOrchestrator` + `TaskGraph` com guarda limpa para não-repo e `EMPTY_TREE`), `list_runs`, `inspect_run` e `deliver_work`.
  - `agentic-shell.ts` (624 linhas): REPL enxuta com banner ao vivo, atalhos `!cmd` / `/help` / `/agents` / `/runs` / `/undo` / `/compact` / `/clear` / `/exit`, prompt único de aprovação (`Enter/y/sim`, `a/always`, `n/não`, ou texto livre).
- **Config & CLI:**
  - Adicionado bloco `coordinator` em `packages/shared/src/config.ts` (`provider`, `model`, `apiKey`, `baseUrl`, `maxToolTurns`, `timeoutSeconds`) + `resolveGeminiApiKey`, `resolveGeminiBaseUrl` e `resolveCoordinatorModel` (padrão `gemini-2.5-flash`).
  - `apps/cli/src/cli.ts`: comando padrão `tf` agora inicia diretamente a `AgenticShell` (v2); flag `--legacy` mantida temporariamente para contingência antes da Fase 5.
- **Testes adicionados:** `packages/conversation/tests/v2-agentic-coordinator.test.ts` (10 testes cobrindo PolicyGate, todos os model clients, fluxo completo do `interviewer` com 4 agentes read-only sem Git + `git init` ao vivo, redirecionamento limpo sem estado preso, permissão por sessão, execução real em worktree + `deliver_work` + `/undo`, e REPL em pipe).
- **Próximo passo (Fase 5):** Dogfooding real da v2 (especialmente no projeto `interviewer` com `GEMINI_API_KEY` configurada ou fallback CLI/OpenAI), ajustes finos que surgirem no uso real, e então poda definitiva do `interactive-shell.ts` legado e dos módulos descontinuados (`operator`, `voice`, `daemon`, regexes antigos).

### 2026-12-01 — Fase 0 concluída e ADRs 1–5 fechadas
- **Problema observado em uso real:** No projeto `/Users/edereduardo/projects/interviewer` (sem `.git`), um prompt read-only multi-agente falhou com `is not a git repository`, deixou `currentGraph` e `AWAITING_PLAN_APPROVAL` presos e sequestrou todos os prompts seguintes (`você pode rodar o "git init"...`) em um loop infinito de `✦ Revised Plan`.
- **Correção imediata aplicada na v1:** `clearPendingPlan()`, `refreshRepoStateIfInitialized()`, suporte conversacional a `git init` com confirmação obrigatória e bloqueio em pastas pai de múltiplos repos.
- **Marco arquitetural:** Criado este documento vivo, fechadas as ADRs 1–5 e adicionado ponteiro em `CLAUDE.md`.
