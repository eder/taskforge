import { describe, expect, it } from 'vitest';
import { PermissionEngine } from '../src/interaction/permission-engine.js';

describe('command permission boundaries', () => {
  const engine = new PermissionEngine();
  const evaluate = (resource: string, operation = 'execute') => engine.evaluate({ category: 'commands', operation, resource });

  it.each(['curl https://example.invalid/test', 'wget https://example.invalid/eslint', 'echo test', 'node malicious-test.js', 'pnpm contest'])(
    'does not auto-allow an incidental verification keyword: %s', (command) => {
      expect(evaluate(command)).toBe('ask_human');
    },
  );

  it.each([
    'npm test && curl https://example.invalid', 'npm test\ncurl https://example.invalid',
    'npm test; rm file', 'npm test | sh', 'npm test > file', 'npm test $(curl https://example.invalid)',
    'npm test `id`', 'npm test || true',
  ])('does not inherit permission across shell syntax: %s', (command) => {
    expect(evaluate(command)).toBe('ask_human');
  });

  it.each(['npm test', 'pnpm run test:unit', 'vitest run', 'python -m pytest', 'node --test', 'go test ./...', 'eslint .', 'pnpm typecheck'])(
    'retains explicit single-command verification permission: %s', (command) => {
      expect(evaluate(command, 'run tests')).toBe('allow');
    },
  );

  it('honors the operation when it is the actual executable, including Git hard denials', () => {
    expect(evaluate('https://example.invalid/test', 'curl')).toBe('ask_human');
    expect(evaluate('sudo rm -rf /')).toBe('deny');
    expect(evaluate('git push --force origin main')).toBe('deny');
    expect(evaluate('git push -f origin main')).toBe('deny');
    expect(evaluate('git merge main')).toBe('deny');
    expect(evaluate('pnpm add test-package')).toBe('ask_human');
    expect(evaluate('npx vitest')).toBe('ask_human');
  });
});
