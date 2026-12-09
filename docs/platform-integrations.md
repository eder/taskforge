# TaskForge V2 Platform Integrations

All supported interactive surfaces use the V2 AgentSession runtime. The CLI, TypeScript SDK, MCP Server and local Web Cockpit share durable sessions, plans, tool events, and deterministic policy. For examples see [Modern Agent CLI](modern-agent-cli.md).

## Local Web Cockpit

Launch with:

    tf ui --port 4310

The dashboard binds only to 127.0.0.1. State is available at /api/state, live events at /api/events (SSE), and safe Git diff at /api/diff.

The V2 cockpit displays saved sessions with plan/code mode and status, update_plan steps, recent structured tool history, linked worktree runs, token usage/cache-hit ratio, and durable Work Memory. It uses prepareReadOnlyGit instead of invoking unsafe Git diff callbacks. It does not fabricate dollar costs when billing data is unavailable.

The /api/action endpoint enforces Host/Origin/Sec-Fetch-Site checks, a per-launch action token, JSON input validation and a 64 KiB body limit. Browser memory shortcuts that bypass V2 permissions have been removed.

## MCP Server

Run:

    tf mcp serve

Configure the working directory to the repository in your MCP-capable IDE. The server speaks JSON-RPC 2.0 over newline-delimited stdio, with protocol version 2024-11-05.

| Tool | Purpose |
|---|---|
| taskforge_status | Inspect Git health, active V2 session, plan and recent runs |
| taskforge_sessions | List, resume, fork or create durable sessions |
| taskforge_plan | Inspect update_plan or plan a new objective |
| taskforge_code_graph | Run native search, affected, file or dependency path queries |
| taskforge_memory | Read or search bounded, durable project lessons |
| taskforge_runs | List orchestrated worktree runs |
| taskforge_ask | Send a structured V2 turn; plan mode is the default |

The taskforge_ask tool accepts a prompt and an optional plan/code mode. Code mode must be explicitly selected; policy checks and approval barriers still apply. MCP does not autoapprove workspace modifications.

Resources taskforge://sessions and taskforge://memory expose bounded validated data. Session resources include metadata and summaries, not raw private tool transcripts by default. The old blueprint/council/checkpoints commands are not exposed.

## TypeScript SDK

Create a new TaskForgeClient and use its typed AgentSession, or forward its structured methods:

    import { TaskForgeClient } from '@taskforge/conversation';

    const client = new TaskForgeClient({ repoRoot: process.cwd(), mode: 'plan' });
    const unsubscribe = client.subscribe(({ event }) => {
      if (event.type === 'tool_end') console.log(event.result.name);
    });

    try {
      const outcome = await client.send('Inspect the authentication module');
      const plan = client.getSession().plan;
      client.setMode('code');
      const alternate = client.fork('Alternative solution');
      client.resume(alternate.id);
      console.log(outcome.kind, plan.steps);
    } finally {
      unsubscribe();
      client.close();
    }

The primary client.session is a headless AgentSession. Typed APIs include send(), approve(), setMode(), resume(), fork(), newSession(), listSessions() and subscribe(). The legacy run() adapter remains only for explicit terminal-output compatibility; new clients should not parse ANSI strings.

## Other integrations

V2 can use configured OpenAI, Gemini and Ollama coordinators. Its deterministic scheduler runs coding workers in protected worktrees, with verification and review gates. Native Code Graph and Work Memory work offline; Graphify discovery is passive and never executes Python tools automatically.

The local Web Cockpit is a read-focused application. For writes use V2 code mode and approved tools. These are filesystem and policy safeguards, not an OS-level sandbox.
