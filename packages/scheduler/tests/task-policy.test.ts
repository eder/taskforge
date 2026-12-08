import { describe, expect, it } from 'vitest';
import { getDefaultConfig } from '@taskforge/shared';
import { Task } from '@taskforge/core';
import { allowedWritersForTask, commandsForVerificationTask, verificationCommandsForTask, policyScopesOverlap } from '../src/task-policy.js';

function task(scope: string[]): Task {
  return {
    id: 'TASK-01',
    goalId: 'goal-1',
    title: 'Scoped task',
    description: 'Scoped task',
    type: 'implementation',
    status: 'ready',
    dependencies: [],
    contract: {
      objective: 'Change scoped code',
      allowedScope: scope,
      forbiddenChanges: [],
      acceptanceCriteria: ['Done'],
      dependencies: [],
      completionMode: 'mutation',
    },
    acceptanceCriteria: ['Done'],
    reworkCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe('task policy', () => {
  it('treats a repository-wide rule written as ** like *', () => {
    const config = getDefaultConfig();
    config.ownership.rules = [{ scope: '**', writers: ['codex'] }];

    expect([...allowedWritersForTask(task(['src/**']), config)!]).toEqual(['codex']);
    expect([...allowedWritersForTask(task(['src/a.ts']), config)!]).toEqual(['codex']);
  });

  it('does not let a narrower rule govern a task whose scope is ** (the whole repository)', () => {
    const config = getDefaultConfig();
    config.ownership.rules = [{ scope: 'ios/**', writers: ['codex'] }];

    expect(allowedWritersForTask(task(['**']), config)).toBeUndefined();
  });


  it('restricts writers using the most-specific matching scope', () => {
    const config = getDefaultConfig();
    config.ownership.rules = [
      { scope: '*', writers: ['claude', 'codex', 'agy'] },
      { scope: 'ios/**', writers: ['codex'] },
    ];

    expect([...allowedWritersForTask(task(['ios/**']), config)!]).toEqual(['codex']);
  });

  it('does not infer narrow ownership for an unresolved repository-wide scope', () => {
    const config = getDefaultConfig();
    config.ownership.rules = [{ scope: 'ios/**', writers: ['codex'] }];

    expect(allowedWritersForTask(task(['*']), config)).toBeUndefined();
  });

  it('returns an empty writer set when multiple task scopes have conflicting ownership', () => {
    const config = getDefaultConfig();
    config.ownership.rules = [
      { scope: 'ios/**', writers: ['codex'] },
      { scope: 'server/**', writers: ['claude'] },
    ];

    expect([...allowedWritersForTask(task(['ios/**', 'server/**']), config)!]).toEqual([]);
  });

  it('returns scoped verification commands for matching task scope', () => {
    const config = getDefaultConfig();
    config.verification.commands = ['git diff --check'];
    config.verification.scopedCommands = [
      { scope: 'ios/**', commands: ['swiftc -parse ios/ZairaCompanion/*.swift'] },
    ];

    expect(verificationCommandsForTask(task(['ios/**']), config)).toEqual([
      'git diff --check',
      'swiftc -parse ios/ZairaCompanion/*.swift',
    ]);
  });
});

describe('commandsForVerificationTask', () => {
  const written = (commands: string[]): Task => {
    const t = task(['src/**']);
    t.contract.verification = { commands, expectation: 'pass' } as Task['contract']['verification'];
    return t;
  };

  it('runs what the project configured instead of what the planner guessed', () => {
    const config = getDefaultConfig();
    config.verification.commands = ['python3 -m venv .venv && .venv/bin/python -m pytest -q'];
    expect(commandsForVerificationTask(written(['python -m pytest']), config)).toEqual([
      'python3 -m venv .venv && .venv/bin/python -m pytest -q',
    ]);
  });

  it('uses the planner\'s commands when the project configured none', () => {
    const config = getDefaultConfig();
    config.verification.commands = [];
    expect(commandsForVerificationTask(written(['make check']), config)).toEqual(['make check']);
    expect(commandsForVerificationTask(task(['src/**']), config)).toEqual([]);
  });
});

describe('filesOutsideScope case-sensitivity', () => {
  it('tolerates casing differences on case-insensitive filesystems while staying strict on case-sensitive ones', async () => {
    const { filesOutsideScope } = await import('../src/task-policy.js');
    expect(
      filesOutsideScope(
        ['.github/PULL_REQUEST_TEMPLATE.md'],
        ['.github/pull_request_template.md'],
        { caseInsensitive: true },
      ),
    ).toEqual([]);
    expect(
      filesOutsideScope(
        ['.github/PULL_REQUEST_TEMPLATE.md'],
        ['.github/pull_request_template.md'],
        { caseInsensitive: false },
      ),
    ).toEqual(['.github/pull_request_template.md']);
  });
});


describe('review and verification scope overlap', () => {
  it('includes every potentially affected rule for broad or unspecified scope', () => {
    const config = getDefaultConfig();
    config.verification.commands = ['git diff --check'];
    config.verification.scopedCommands = [
      { scope: 'src/auth/**', commands: ['npm run test:auth'] },
      { scope: 'db/migrations/**', commands: ['npm run test:migrations'] },
    ];
    for (const scopes of [['*'], ['**'], ['.'], []]) {
      expect(verificationCommandsForTask(task(scopes), config)).toEqual([
        'git diff --check', 'npm run test:auth', 'npm run test:migrations',
      ]);
    }
    expect(policyScopesOverlap('src/auth/**', 'src/**')).toBe(true);
    expect(policyScopesOverlap('src/auth/**', 'docs/**')).toBe(false);
  });

  it('selects checks for actual changed files in every protected directory', () => {
    const config = getDefaultConfig();
    config.verification.commands = [];
    config.verification.scopedCommands = [
      { scope: 'src/**', commands: ['npm run test:src'] },
      { scope: 'src/auth/**', commands: ['npm run test:auth'] },
      { scope: 'db/migrations/**', commands: ['npm run test:migrations'] },
    ];
    expect(verificationCommandsForTask(task(['*']), config, [
      'src/auth/login.ts', 'db/migrations/001.sql',
    ])).toEqual(['npm run test:auth', 'npm run test:migrations']);
    expect(verificationCommandsForTask(task(['*']), config, ['docs/README.md'])).toBeUndefined();
    // Changes outside the planned scope still require protection, even if
    // repository scope enforcement is separately disabled by the user.
    expect(verificationCommandsForTask(task(['docs/**']), config, ['src/auth/login.ts'])).toEqual(['npm run test:auth']);
  });
});
