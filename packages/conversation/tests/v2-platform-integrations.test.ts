import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { TaskForgeDatabase } from '@taskforge/persistence';
import {
  LocalWebCockpitServer,
  TaskForgeClient,
  TaskForgeMcpServer,
  type CoordinatorModelClient,
} from '../src/index.js';

// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');

const stubModel: CoordinatorModelClient = {
  id: 'stub',
  async describe() {
    return { provider: 'OpenAI', model: 'gpt-5.4-nano', ready: true };
  },
  async generateTurn() {
    return { text: 'OK from v2 coordinator', toolCalls: [], providerLabel: 'OpenAI (gpt-5.4-nano)' };
  },
};

describe('TaskForge v2 Platform Integrations (SDK, Local Web Cockpit & MCP Server)', () => {
  let repoRoot: string;

  beforeEach(() => {
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-v2-platform-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@taskforge.dev'], { cwd: repoRoot, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'TaskForge Test'], { cwd: repoRoot, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoRoot, 'README.md'), '# Platform Test\n');
    execFileSync('git', ['add', '-A'], { cwd: repoRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'chore: init'], { cwd: repoRoot, stdio: 'ignore' });
  });

  afterEach(() => {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  });

  it('drives TaskForgeClient (SDK) over the v2 AgenticShell kernel, including /health, /dash, memory, and LocalWebCockpit', async () => {
    const db = new TaskForgeDatabase(':memory:');
    const client = new TaskForgeClient({
      repoRoot,
      database: db,
      modelClient: stubModel,
    });

    try {
      const health = plain(await client.run('/health'));
      expect(health).toContain('TaskForge System Health');
      expect(health).toContain('gpt-5.4-nano');

      const dash = plain(await client.run('/dash'));
      expect(dash).toContain('TASKFORGE CONTROL PLANE');

      client.remember('Always run pnpm lint before PR', 'decision');
      expect(client.getMemory().some((m) => m.text.includes('pnpm lint'))).toBe(true);

      const ui = await client.startLocalUi(0);
      try {
        expect(ui.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        const res = await fetch(`${ui.url}/api/state`);
        expect(res.ok).toBe(true);
        const state = (await res.json()) as { branch?: string; memory?: Array<{ text: string }> };
        expect(state.branch).toBe('main');
        expect(state.memory?.some((m) => m.text.includes('pnpm lint'))).toBe(true);
      } finally {
        await ui.stop();
      }
    } finally {
      client.close();
      db.close();
    }
  });

  it('serves decoupled MCP JSON-RPC 2.0 requests cleanly over v2 TaskForgeClient', async () => {
    const db = new TaskForgeDatabase(':memory:');
    const client = new TaskForgeClient({ repoRoot, database: db, modelClient: stubModel });
    const mcp = new TaskForgeMcpServer({
      repoRoot,
      executeShellCommand: (cmd) => client.run(cmd),
    });

    try {
      const initRes = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
      expect(initRes?.error).toBeUndefined();

      const toolsRes = await mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const result = toolsRes?.result as { tools?: Array<{ name: string }> };
      expect(result.tools?.map((t) => t.name)).toContain('taskforge_status');
      expect(result.tools?.map((t) => t.name)).toContain('taskforge_memory');

      const addMem = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'taskforge_memory', arguments: { action: 'add', text: 'Use strict TypeScript' } },
      });
      expect(addMem?.error).toBeUndefined();
      expect(client.getMemory().some((m) => m.text.includes('strict TypeScript'))).toBe(true);
    } finally {
      client.close();
      db.close();
    }
  });

  it('starts standalone LocalWebCockpitServer with zero legacy shell dependencies', async () => {
    const db = new TaskForgeDatabase(':memory:');
    const cockpit = new LocalWebCockpitServer({ repoRoot, db, port: 0 });
    try {
      const { url } = await cockpit.start();
      const htmlRes = await fetch(url);
      expect(htmlRes.ok).toBe(true);
      expect(await htmlRes.text()).toContain('TaskForge');
    } finally {
      await cockpit.stop();
      db.close();
    }
  });
});
