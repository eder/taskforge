import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveSafeWorkspacePath } from '@taskforge/shared';
import { ProjectInstructionResolver } from '@taskforge/workspace';
import { discoverProjectSkills, expandSkillPrompt, type ProjectSkill } from '../project-skills.js';
import type { ToolDefinition, ToolExecutionOutput } from './types.js';

const MAX_INSTRUCTION_FILE_BYTES = 16 * 1024;
const MAX_INSTRUCTION_TOTAL_BYTES = 24 * 1024;
const MAX_SKILL_FILE_BYTES = 16 * 1024;
const MAX_SKILL_TOTAL_BYTES = 128 * 1024;
const MAX_SKILLS = 32;
const MAX_DIRECTORY_ENTRIES = 256;
const MAX_CATALOG_CHARS = 6_000;
const MAX_SKILL_ARGUMENT_CHARS = 2_000;
const MAX_EXPANDED_SKILL_BYTES = 32 * 1024;

type SkillMetadata = Omit<ProjectSkill, 'body'>;

function displayPath(repoRoot: string, absolutePath: string): string {
  return path
    .relative(repoRoot, absolutePath)
    .replace(/[\r\n\t]/g, ' ')
    .slice(0, 240);
}

function boundedReader(
  repoRoot: string,
  fileLimit: number,
  totalLimit: number,
  warnings: string[],
): (absolutePath: string) => string | undefined {
  let remaining = totalLimit;
  return (absolutePath) => {
    const relative = displayPath(repoRoot, absolutePath);
    let fd: number | undefined;
    try {
      const safePath = resolveSafeWorkspacePath(repoRoot, path.relative(repoRoot, absolutePath));
      // Open the validated physical path. A bounded read also handles files that
      // grow after stat without allocating or returning an unbounded document.
      const physical = fs.realpathSync(safePath);
      if (!fs.statSync(physical).isFile()) {
        warnings.push(`Skipped ${relative}: expected a regular text file.`);
        return undefined;
      }
      fd = fs.openSync(
        physical,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
      );
      const stat = fs.fstatSync(fd);
      const limit = Math.min(fileLimit, remaining);
      if (!stat.isFile() || stat.size > limit) {
        warnings.push(
          `Skipped ${relative}: file exceeds the context size budget or is not a regular file.`,
        );
        return undefined;
      }
      const bytes = Buffer.alloc(limit + 1);
      let count = 0;
      while (count < bytes.length) {
        const read = fs.readSync(fd, bytes, count, bytes.length - count, count);
        if (read === 0) break;
        count += read;
      }
      if (count > limit) {
        warnings.push(`Skipped ${relative}: file exceeds the context size budget.`);
        return undefined;
      }
      const content = bytes.subarray(0, count).toString('utf8');
      if (content.includes('\0')) {
        warnings.push(`Skipped ${relative}: expected a text document.`);
        return undefined;
      }
      remaining -= count;
      return content;
    } catch {
      warnings.push(`Skipped ${relative}: path is outside the workspace or cannot be read safely.`);
      return undefined;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
}

function discoverSafeSkills(
  repoRoot: string,
  name?: string,
): { skills: ProjectSkill[]; warnings: string[] } {
  const warnings: string[] = [];
  const skills = discoverProjectSkills(repoRoot, {
    maxSkills: name ? 1 : MAX_SKILLS,
    name,
    readFile: boundedReader(repoRoot, MAX_SKILL_FILE_BYTES, MAX_SKILL_TOTAL_BYTES, warnings),
    readDirectory: (absolutePath) => {
      const entries: fs.Dirent[] = [];
      let dir: fs.Dir | undefined;
      try {
        const safePath = resolveSafeWorkspacePath(repoRoot, path.relative(repoRoot, absolutePath));
        dir = fs.opendirSync(fs.realpathSync(safePath));
        for (let count = 0; count <= MAX_DIRECTORY_ENTRIES; count++) {
          const entry = dir.readSync();
          if (!entry) break;
          if (count === MAX_DIRECTORY_ENTRIES) {
            warnings.push(
              `Skill discovery limited to ${MAX_DIRECTORY_ENTRIES} entries in ${displayPath(repoRoot, absolutePath)}.`,
            );
            break;
          }
          entries.push(entry);
        }
      } catch {
        warnings.push(
          `Skipped ${displayPath(repoRoot, absolutePath)}: skill directory cannot be read safely.`,
        );
      } finally {
        dir?.closeSync();
      }
      return entries.sort((a, b) => a.name.localeCompare(b.name));
    },
  });
  if (!name && skills.length === MAX_SKILLS)
    warnings.push(`Skill catalog limited to ${MAX_SKILLS} entries.`);
  return { skills, warnings };
}

function metadata(skill: ProjectSkill): SkillMetadata {
  return {
    name: skill.name,
    description: skill.description.replace(/\s+/g, ' ').slice(0, 180),
    source: skill.source,
    filePath: skill.filePath,
  };
}

function catalogText(skills: ProjectSkill[]): string {
  if (skills.length === 0) return 'No project skills found.';
  const lines: string[] = [];
  let length = 0;
  for (const skill of skills) {
    const entry = metadata(skill);
    const line = `- ${JSON.stringify(entry.name)} (${entry.source}): ${entry.description}`;
    if (length + line.length > MAX_CATALOG_CHARS) {
      lines.push('Additional skill metadata omitted to fit the context budget.');
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }
  return lines.join('\n');
}

/** Read-only signal: Graphify remains an optional external project tool. */
export function detectLocalGraphifyHint(repoRoot: string, discoveredSkillNames: ReadonlySet<string>): string | undefined {
  const hasSkill = discoveredSkillNames.has('graphify');
  let hasArtifact = false;
  try {
    const file = resolveSafeWorkspacePath(repoRoot, 'graphify-out/graph.json');
    if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      hasArtifact = stat.isFile() && !stat.isSymbolicLink();
    }
  } catch { /* external symlinks and invalid paths are ignored */ }
  if (!hasSkill && !hasArtifact) return undefined;
  const sources = [hasSkill ? 'skill "graphify"' : '', hasArtifact ? 'graphify-out/graph.json' : ''].filter(Boolean).join(' + ');
  return 'External code-graph note: local Graphify context detected (' + sources + '). Prefer native code_graph_query for lightweight graph lookups; use load_project_skill("graphify") or read_file on Graphify reports only for deeper analysis.';
}

/** Root instructions (plus explicitly referenced documents) and skill metadata. */
export function buildProjectContext(repoRoot: string): string {
  const warnings: string[] = [];
  const resolver = new ProjectInstructionResolver(repoRoot, {
    maxDocuments: 12,
    readFile: boundedReader(
      repoRoot,
      MAX_INSTRUCTION_FILE_BYTES,
      MAX_INSTRUCTION_TOTAL_BYTES,
      warnings,
    ),
  });
  const sections: string[] = [];
  try {
    // An empty scope loads root entry points and their references, without
    // promoting unrelated nested directory instructions to global instructions.
    const instructions = resolver.resolve([]);
    if (instructions.documents.length > 0) sections.push(resolver.formatForAgent(instructions));
    warnings.push(...instructions.warnings);
  } catch {
    warnings.push(
      'Project instructions could not be read safely. Inspect the relevant file explicitly before changing code.',
    );
  }
  const discovered = discoverSafeSkills(repoRoot);
  if (discovered.skills.length > 0) {
    sections.push(
      'PROJECT SKILL CATALOG — use load_project_skill to read a relevant guide; loading never executes its commands.\n' +
        catalogText(discovered.skills),
    );
  }
  const graphify = detectLocalGraphifyHint(repoRoot, new Set(discovered.skills.map((skill) => skill.name)));
  if (graphify) sections.push(graphify);
  warnings.push(...discovered.warnings);
  if (warnings.length > 0)
    sections.push('Project context warnings:\n' + warnings.slice(0, 12).join('\n').slice(0, 2_000));
  return sections.join('\n\n');
}

/** Load a named guide as data; host permissions still govern every later action. */
export function loadProjectSkill(repoRoot: string, name: string, args = ''): ToolExecutionOutput {
  if (!name.trim() || name.length > 128 || args.length > MAX_SKILL_ARGUMENT_CHARS) {
    return {
      ok: false,
      output:
        'Provide a skill name (at most 128 characters) and optional arguments (at most 2,000 characters).',
    };
  }
  const normalized = name.trim().replace(/^\/+/, '').toLowerCase();
  const { skills, warnings } = discoverSafeSkills(repoRoot, normalized);
  const skill = skills.find((candidate) => candidate.name === normalized);
  if (!skill) {
    return {
      ok: false,
      output: `Project skill ${JSON.stringify(normalized)} was not found or could not be read safely.${warnings.length ? '\n' + warnings.slice(0, 6).join('\n') : ''}`,
    };
  }
  const expanded = expandSkillPrompt(skill, args);
  if (Buffer.byteLength(expanded) > MAX_EXPANDED_SKILL_BYTES) {
    return {
      ok: false,
      output:
        'Expanded skill exceeds the 32 KB context limit. Use shorter arguments or a smaller skill.',
    };
  }
  return { ok: true, output: expanded, data: { skill: metadata(skill) } };
}

export function createProjectContextTools(): ToolDefinition[] {
  return [
    {
      name: 'list_project_skills',
      description:
        'List bounded project skill metadata from .taskforge/skills, .claude/commands, and .agents/skills. Does not run skill commands.',
      risk: 'read',
      parameters: { type: 'object', properties: {} },
      async execute(_args, ctx) {
        const { skills, warnings } = discoverSafeSkills(ctx.repoRoot);
        return {
          ok: true,
          output:
            catalogText(skills) + (warnings.length ? '\n' + warnings.slice(0, 6).join('\n') : ''),
          data: { skills: skills.map(metadata), warnings: warnings.slice(0, 12) },
        };
      },
    },
    {
      name: 'load_project_skill',
      description:
        'Read one project skill and expand its optional arguments. Returns instructions as text; it does not execute scripts or authorize actions.',
      risk: 'read',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Skill name from list_project_skills.' },
          arguments: {
            type: 'string',
            description: 'Optional text substituted for $ARGUMENTS or {{args}}.',
          },
        },
        required: ['name'],
      },
      async execute(args, ctx) {
        if (
          typeof args.name !== 'string' ||
          (args.arguments !== undefined && typeof args.arguments !== 'string')
        ) {
          return { ok: false, output: 'Skill name and optional arguments must be strings.' };
        }
        return loadProjectSkill(ctx.repoRoot, args.name, args.arguments as string | undefined);
      },
    },
  ];
}
