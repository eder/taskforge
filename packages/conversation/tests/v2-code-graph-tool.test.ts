import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCodeGraphTools } from '../src/v2/tools-code-graph.js';
import { validateToolArguments } from '../src/v2/tool-validation.js';
import { PolicyGate } from '../src/v2/policy-gate.js';

describe('native v2 code_graph_query', () => {
  let root: string;
  const tool = createCodeGraphTools()[0];
  const write = (file: string, text: string) => {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tf-graph-tool-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    write('packages/auth/src/token.ts', 'export const issueToken = () => "abc";\n');
    write('packages/auth/src/index.ts', "export * from './token.js';\n");
    write('packages/service/src/use.ts', "import { issueToken } from '../../auth/src/index.js';\nexport const run = issueToken;\n");
    write('packages/service/tests/use.test.ts', "import { run } from '../src/use.js';\n");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('validates cross-field constraints and permits graph reads in plan mode', async () => {
    expect(tool.parallelSafe).toBe(false);
    for (const args of [
      { action: 'search' },
      { action: 'path', path: 'packages/auth/src/token.ts' },
      { action: 'file', path: '../outside.ts' },
      { action: 'search', query: 'token', limit: 50 },
      { action: 'affected', path: 'packages/auth/src/token.ts', maxDepth: 9 },
    ]) {
      if (args.action === 'file') {
        expect((await tool.execute(args, { repoRoot: root })).ok).toBe(false);
      } else {
        expect(validateToolArguments(tool, args)).toBeDefined();
      }
    }
    const gate = new PolicyGate(root, { mode: 'plan', autoApprove: true });
    expect(gate.evaluate(tool, { id: 'graph', name: tool.name, args: { action: 'search', query: 'token' } }).decision).toBe('allow');
  });

  it('searches, inspects, traces impact and finds dependency chains under the output budget', async () => {
    for (const args of [
      { action: 'search', query: 'issueToken' },
      { action: 'file', path: 'packages/auth/src/token.ts' },
      { action: 'affected', path: 'packages/auth/src/token.ts', maxDepth: 3 },
      { action: 'path', path: 'packages/service/tests/use.test.ts', targetPath: 'packages/auth/src/token.ts' },
    ]) {
      const result = await tool.execute(args, { repoRoot: root });
      expect(result.ok).toBe(true);
      expect(result.output.length).toBeLessThanOrEqual(2_400);
      expect(result.output).toContain('packages/auth/src/token.ts');
    }
    const impact = await tool.execute({ action: 'affected', path: 'packages/auth/src/token.ts', maxDepth: 3 }, { repoRoot: root });
    expect(impact.output).toContain('packages/service/tests/use.test.ts');
    expect(impact.output).toContain('Suggested scopes:');
  });

  it('rejects paths outside the workspace and returns clean missing-file results', async () => {
    expect((await tool.execute({ action: 'affected', path: '../escape.ts' }, { repoRoot: root })).ok).toBe(false);
    expect((await tool.execute({ action: 'file', path: 'not-a-file.ts' }, { repoRoot: root })).ok).toBe(false);
  });
});
