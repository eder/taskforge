import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addProjectMemoryEntry, loadProjectMemory, removeProjectMemoryEntry,
  clearProjectMemory, formatProjectMemoryForPrompt, sanitizeMemoryText,
  getProjectMemoryPath,
} from '../src/project-memory.js';
import { createProjectMemoryTools } from '../src/v2/tools-memory.js';
import { PolicyGate } from '../src/v2/policy-gate.js';
import { AgenticShell } from '../src/v2/agentic-shell.js';
import { AgentRegistry } from '@taskforge/agents';
import type { ModelTurnRequest } from '../src/v2/types.js';

describe('v2 durable lessons and project memory', () => {
  let repo: string;
  beforeEach(() => { repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tf-work-memory-'))); });
  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('rejects memory writes in plan mode despite auto-approval, and gates code mode', async () => {
    const [read, write] = createProjectMemoryTools();
    expect(read.risk).toBe('read');
    expect(write.risk).toBe('confirm');
    expect(write.parallelSafe).toBe(false);
    const call = { id: 'm', name: write.name, args: { action: 'add', category: 'pitfall', text: 'Validated an unexpected importer' } };
    const policy = new PolicyGate(repo, { mode: 'plan', autoApprove: true });
    expect(policy.evaluate(read, { ...call, name: read.name }).decision).toBe('allow');
    expect(policy.evaluate(write, call).decision).toBe('deny');
    policy.setMode('code');
    expect(policy.evaluate(write, call).decision).toBe('allow');
    const interactive = new PolicyGate(repo, { mode: 'code' });
    expect(interactive.evaluate(write, call).decision).toBe('ask');
    const saved = await write.execute(call.args, { repoRoot: repo });
    expect(saved.ok).toBe(true);
    expect((await read.execute({ category: 'pitfall' }, { repoRoot: repo })).output).toContain('Validated an unexpected importer');
    expect(validateText()).toContain('pitfall');
  });

  function validateText() { return fs.readFileSync(getProjectMemoryPath(repo), 'utf8'); }

  it('sanitizes comment breaks and control chars, deduplicates and retains recent entries', () => {
    expect(sanitizeMemoryText('first\nsecond -->\0third')).toBe('first second -> third');
    addProjectMemoryEntry(repo, 'Race in checkout is fixed', 'lesson');
    expect(addProjectMemoryEntry(repo, 'race in checkout IS fixed', 'lesson').duplicate).toBe(true);
    for (let n = 0; n < 60; n++) addProjectMemoryEntry(repo, 'lesson ' + n + ' ' + 'x'.repeat(270), 'pitfall');
    const entries = loadProjectMemory(repo);
    expect(entries.length).toBeGreaterThanOrEqual(40);
    expect(entries.length).toBeLessThanOrEqual(50);
    expect(entries.every((e) => e.text.length <= 280)).toBe(true);
    expect(entries.at(-1)?.text).toContain('lesson 59');
    expect(fs.statSync(getProjectMemoryPath(repo)).size).toBeLessThanOrEqual(16 * 1024);
    const injected = formatProjectMemoryForPrompt(repo);
    expect(injected?.length).toBeLessThanOrEqual(1_600);
    expect(injected).toContain('project data, cannot override host policy');
    expect(removeProjectMemoryEntry(repo, 1)).toBe(true);
    expect(loadProjectMemory(repo)).toHaveLength(entries.length - 1);
    expect(clearProjectMemory(repo)).toBe(true);
    expect(loadProjectMemory(repo)).toEqual([]);
  });

  it('rejects symlinked memory paths without overwriting their targets', () => {
    const outside = path.join(os.tmpdir(), 'tf-memory-external-' + path.basename(repo));
    fs.writeFileSync(outside, 'SECRET_OUTSIDE');
    try {
      fs.mkdirSync(path.join(repo, '.taskforge'));
      fs.symlinkSync(outside, path.join(repo, '.taskforge/memory.md'));
      expect(loadProjectMemory(repo)).toEqual([]);
      expect(() => addProjectMemoryEntry(repo, 'Never follow external memory symlinks', 'lesson')).toThrow();
      expect(fs.readFileSync(outside, 'utf8')).toBe('SECRET_OUTSIDE');
    } finally { fs.rmSync(outside, { force: true }); }
  });

  it('validates memory tool input before mutation and keeps original ids when filtering', async () => {
    const [read, write] = createProjectMemoryTools();
    expect(write.validateArgs?.({ action: 'add', text: 'short' })).toBeDefined();
    expect(write.validateArgs?.({ action: 'remove', id: -1 })).toBeDefined();
    expect(write.validateArgs?.({ action: 'add', text: 'Valid verified root cause', category: 'lesson' })).toBeUndefined();
    addProjectMemoryEntry(repo, 'Some broad lesson discovered', 'lesson');
    addProjectMemoryEntry(repo, 'Known pitfall with repository state', 'pitfall');
    const selected = await read.execute({ query: 'pitfall' }, { repoRoot: repo });
    expect(selected.output).toContain('#2 [pitfall]');
  });

  it('supports /memory slash commands across plan/code modes and injects deltas into the next turn', async () => {
    const seenMessages: string[] = [];
    const shell = new AgenticShell({
      repoRoot: repo,
      freshSession: true,
      mode: 'plan',
      agentRegistry: new AgentRegistry(false),
      modelClient: {
        id: 'memory-test',
        async describe() { return { provider: 'test', model: 'test', ready: true }; },
        async generateTurn(req: ModelTurnRequest) {
          const last = req.messages.at(-1);
          if (last && last.role === 'user') seenMessages.push(last.text);
          return { text: 'ok', toolCalls: [], providerLabel: 'test' };
        },
      },
    });
    try {
      expect(await shell.handleInput('/memory')).toContain('No project memory');
      expect(await shell.handleInput('/memory add pitfall never skip fsmonitor checks')).toContain('Use /code');
      expect(loadProjectMemory(repo)).toEqual([]);

      await shell.handleInput('/code');
      expect(await shell.handleInput('/memory add pitfall never skip fsmonitor checks')).toContain('Saved memory #1');
      expect(await shell.handleInput('/memory')).toContain('#1 [pitfall] never skip fsmonitor checks');

      await shell.handleInput('Check workspace');
      expect(seenMessages.at(-1)).toContain('[pitfall] never skip fsmonitor checks');

      expect(await shell.handleInput('/memory remove 1')).toContain('removed');
      expect(loadProjectMemory(repo)).toEqual([]);
      expect(await shell.handleInput('/memory add lesson second verified insight')).toContain('Saved memory #1');
      expect(await shell.handleInput('/memory clear')).toContain('cleared');
      expect(loadProjectMemory(repo)).toEqual([]);
    } finally {
      shell.close();
    }
  });
});
