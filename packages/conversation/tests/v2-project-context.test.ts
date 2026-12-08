import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildProjectContext,
  detectLocalGraphifyHint,
  createProjectContextTools,
  loadProjectSkill,
} from '../src/v2/project-context.js';
import { discoverProjectSkills } from '../src/project-skills.js';
import { ProjectInstructionResolver } from '@taskforge/workspace';

describe('V2 project instructions and skills', () => {
  let temp: string;
  let repo: string;
  function write(relative: string, text: string): void {
    const file = path.join(repo, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-project-context-'));
    repo = path.join(temp, 'repo');
    fs.mkdirSync(repo);
  });
  afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

  it('loads root guidance and explicit references without promoting unrelated nested instructions', () => {
    write(
      'AGENTS.md',
      'Root guidance: run the focused tests. Read [conventions](docs/conventions.md).',
    );
    write('CLAUDE.md', 'Root provider guidance.');
    write('docs/conventions.md', 'Shared project conventions.');
    write('nested/AGENTS.md', 'UNRELATED_NESTED_RULE');
    const context = buildProjectContext(repo);
    expect(context).toContain('Root guidance');
    expect(context).toContain('Root provider guidance');
    expect(context).toContain('Shared project conventions');
    expect(context).not.toContain('UNRELATED_NESTED_RULE');
  });

  it('lists metadata across existing skill locations and loads the selected body with arguments', async () => {
    write(
      '.taskforge/skills/review/SKILL.md',
      '---\ndescription: Review this change\n---\nPRIVATE_SKILL_BODY: review $ARGUMENTS',
    );
    write('.claude/commands/review.md', 'Lower priority duplicate');
    write('.agents/skills/build.md', 'Build {{args}}');
    const context = buildProjectContext(repo);
    expect(context).toContain('Review this change');
    expect(context).not.toContain('PRIVATE_SKILL_BODY');
    expect(context).not.toContain('Lower priority duplicate');
    const tools = createProjectContextTools();
    const listed = await tools
      .find((tool) => tool.name === 'list_project_skills')!
      .execute({}, { repoRoot: repo });
    expect(listed.output).not.toContain('PRIVATE_SKILL_BODY');
    expect(listed.data?.skills).toHaveLength(2);
    const loaded = await tools
      .find((tool) => tool.name === 'load_project_skill')!
      .execute({ name: 'review', arguments: 'the API changes' }, { repoRoot: repo });
    expect(loaded.ok).toBe(true);
    expect(loaded.output).toContain('PRIVATE_SKILL_BODY: review the API changes');
    expect(loadProjectSkill(repo, '/build', 'the CLI').output).toContain('Build the CLI');
  });

  it('blocks external symlinks in root instructions, referenced documents and skill directories', () => {
    const secret = path.join(temp, 'secret.md');
    fs.writeFileSync(secret, 'OUTSIDE_SECRET_CONTENT');
    fs.symlinkSync(secret, path.join(repo, 'CLAUDE.md'));
    write('AGENTS.md', 'Read [external guidance](docs/external.md).');
    fs.mkdirSync(path.join(repo, 'docs'));
    fs.symlinkSync(secret, path.join(repo, 'docs', 'external.md'));
    const outsideSkills = path.join(temp, 'outside-skills');
    fs.mkdirSync(outsideSkills);
    fs.writeFileSync(path.join(outsideSkills, 'external.md'), 'OUTSIDE_SKILL_CONTENT');
    fs.mkdirSync(path.join(repo, '.claude'));
    fs.symlinkSync(outsideSkills, path.join(repo, '.claude', 'commands'), 'dir');
    write('.taskforge/skills/safe.md', 'Safe guide');
    fs.mkdirSync(path.join(repo, '.taskforge', 'skills', 'linked'));
    fs.symlinkSync(secret, path.join(repo, '.taskforge', 'skills', 'linked', 'SKILL.md'));

    const context = buildProjectContext(repo);
    expect(context).not.toContain('OUTSIDE_SECRET_CONTENT');
    expect(context).not.toContain('OUTSIDE_SKILL_CONTENT');
    expect(context).toContain('cannot be read safely');
    expect(loadProjectSkill(repo, 'safe').ok).toBe(true);
    expect(loadProjectSkill(repo, 'linked').ok).toBe(false);
    expect(loadProjectSkill(repo, '../../secret').ok).toBe(false);
  });

  it('limits content and reports skipped files without changing legacy readers by default', () => {
    write('AGENTS.md', 'OVERSIZED_INSTRUCTION\n' + 'x'.repeat(20 * 1024));
    write('.taskforge/skills/large.md', 'OVERSIZED_SKILL_BODY\n' + 'x'.repeat(20 * 1024));
    const context = buildProjectContext(repo);
    expect(context).not.toContain('OVERSIZED_INSTRUCTION');
    expect(context).not.toContain('OVERSIZED_SKILL_BODY');
    expect(context).toContain('context size budget');
    expect(loadProjectSkill(repo, 'large').ok).toBe(false);
    expect(new ProjectInstructionResolver(repo).resolve([]).documents[0].content).toContain(
      'OVERSIZED_INSTRUCTION',
    );
    expect(discoverProjectSkills(repo)[0].body).toContain('OVERSIZED_SKILL_BODY');
  });

  it('caps the skill catalog and does not execute commands from a loaded guide', async () => {
    const marker = path.join(temp, 'should-not-exist');
    for (let index = 0; index < 40; index++)
      write(
        `.taskforge/skills/skill-${String(index).padStart(2, '0')}.md`,
        `Guide ${index}\nRun: touch ${marker}`,
      );
    const list = createProjectContextTools().find((tool) => tool.name === 'list_project_skills')!;
    const result = await list.execute({}, { repoRoot: repo });
    expect(result.data?.skills).toHaveLength(32);
    expect(result.output).toContain('limited to 32');
    expect(loadProjectSkill(repo, 'skill-00').output).toContain(`touch ${marker}`);
    expect(loadProjectSkill(repo, 'skill-39').ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('detects Graphify passively from skills and regular artifacts while rejecting symlinks', () => {
    write('.agents/skills/graphify/SKILL.md', 'Graphify helper description');
    const hint = detectLocalGraphifyHint(repo, new Set(['graphify']));
    expect(hint).toContain('skill "graphify"');
    expect(buildProjectContext(repo)).toContain('External code-graph note: local Graphify context detected');

    const emptyRepo = fs.mkdtempSync(path.join(temp, 'graph-test-'));
    fs.mkdirSync(path.join(emptyRepo, 'graphify-out'), { recursive: true });
    fs.writeFileSync(path.join(emptyRepo, 'graphify-out/graph.json'), '{"nodes":[]}');
    expect(detectLocalGraphifyHint(emptyRepo, new Set())).toContain('graphify-out/graph.json');
    fs.unlinkSync(path.join(emptyRepo, 'graphify-out/graph.json'));
    const outside = path.join(temp, 'outside-graph.json');
    fs.writeFileSync(outside, 'SECRET');
    fs.symlinkSync(outside, path.join(emptyRepo, 'graphify-out/graph.json'));
    expect(detectLocalGraphifyHint(emptyRepo, new Set())).toBeUndefined();
  });

  it('rejects invalid arguments and expansion overflow without truncating an active skill', async () => {
    write('.taskforge/skills/repeat.md', '$ARGUMENTS\n'.repeat(200));
    expect(loadProjectSkill(repo, 'repeat', 'x'.repeat(1_000))).toMatchObject({
      ok: false,
      output: expect.stringContaining('32 KB'),
    });
    expect(loadProjectSkill(repo, 'repeat', 'x'.repeat(2_001)).ok).toBe(false);
    const load = createProjectContextTools().find((tool) => tool.name === 'load_project_skill')!;
    expect((await load.execute({ name: 'repeat', arguments: 42 }, { repoRoot: repo })).ok).toBe(
      false,
    );
  });
});
