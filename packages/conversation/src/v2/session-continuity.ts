import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GoalRepository, RunRepository, type TaskForgeDatabase } from '@taskforge/persistence';
import type { GitService } from '@taskforge/workspace';
import { loadProjectMemory } from '../project-memory.js';
import type { CoordinatorMessage, ToolDefinition } from './types.js';

export type ContinuitySource = 'taskforge' | 'claude' | 'codex' | 'antigravity';

export interface ExternalSessionExcerpt {
  source: Exclude<ContinuitySource, 'taskforge'>;
  sessionId: string;
  updatedAt: string;
  cwd?: string;
  userMessages: string[];
  lastAssistantMessage?: string;
}

export interface HandoffSnapshotInput {
  repoRoot: string;
  branch?: string;
  headCommit?: string;
  uncommittedCount?: number;
  taskforgeBranches?: string[];
  recentRuns?: Array<{ id: string; status: string; goal?: string }>;
  messages?: readonly CoordinatorMessage[];
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /(\b(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|PASSWORD|PRIVATE_KEY)\s*[:=]\s*["']?)[^\s"'\n]{6,}/gi,
];

/** Redacts secret-looking tokens before saving handoff notes or injecting external session logs. */
export function redactSecrets(raw: string): string {
  let out = raw;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) =>
      typeof prefix === 'string' && prefix.length > 0 ? `${prefix}[REDACTED]` : '[REDACTED]',
    );
  }
  return out;
}

function compactText(raw: string, maxChars: number): string {
  const cleaned = redactSecrets(raw).replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Strict workspace path match (blocks prefix collisions like `/proj/app` vs `/proj/app-2`). */
export function belongsToWorkspace(candidatePath: string | undefined, repoRoot: string): boolean {
  if (!candidatePath || !candidatePath.trim()) return false;
  const root = path.resolve(repoRoot);
  const candidate = path.resolve(candidatePath.trim());
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

export function handoffFilePath(repoRoot: string): string {
  return path.join(repoRoot, '.taskforge', 'handoff.md');
}

/**
 * Layer 1: Writes a concise, tool-agnostic living handoff file (`.taskforge/handoff.md`)
 * readable by TaskForge, Antigravity, Claude Code, and Codex CLI alike.
 */
export function writeHandoffSnapshot(input: HandoffSnapshotInput): string {
  const file = handoffFilePath(input.repoRoot);
  const cleanMessages = (input.messages ?? []).filter(
    (m): m is Extract<CoordinatorMessage, { role: 'user' | 'assistant' }> =>
      (m.role === 'user' || (m.role === 'assistant' && !m.toolCalls?.length)) && Boolean(m.text.trim()),
  );
  const recentUsers = cleanMessages
    .filter((m) => m.role === 'user')
    .slice(-4)
    .map((m) => `- ${compactText(m.text, 220)}`);
  const lastAssistant = [...cleanMessages].reverse().find((m) => m.role === 'assistant');

  const lines: string[] = [
    '# TaskForge Session Handoff',
    '',
    `- **Updated:** ${new Date().toISOString()}`,
    `- **Workspace:** ${path.resolve(input.repoRoot)}`,
    input.branch
      ? `- **Git:** branch \`${input.branch}\` (${input.headCommit === 'EMPTY_TREE' ? 'no commits yet' : (input.headCommit ?? '').slice(0, 8) || 'HEAD'}, ${input.uncommittedCount ?? 0} uncommitted)`
      : '- **Git:** not initialized',
  ];

  if (input.taskforgeBranches && input.taskforgeBranches.length > 0) {
    lines.push(`- **TaskForge branches:** ${input.taskforgeBranches.slice(0, 8).join(', ')}`);
  }

  if (input.recentRuns && input.recentRuns.length > 0) {
    lines.push('', '## Recent Runs');
    for (const r of input.recentRuns.slice(0, 5)) {
      lines.push(`- \`${r.id}\` [${r.status}]${r.goal ? ` — ${compactText(r.goal, 140)}` : ''}`);
    }
  }

  if (recentUsers.length > 0) {
    lines.push('', '## Recent User Requests', ...recentUsers);
  }

  if (lastAssistant) {
    lines.push('', '## Last Assistant Summary', compactText(lastAssistant.text, 900));
  }

  lines.push('');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  return file;
}

export function readHandoffSnapshot(repoRoot: string): string | undefined {
  const file = handoffFilePath(repoRoot);
  if (!fs.existsSync(file)) return undefined;
  try {
    const content = fs.readFileSync(file, 'utf8').trim();
    return content ? redactSecrets(content) : undefined;
  } catch {
    return undefined;
  }
}

function encodeClaudeProjectSlug(repoRoot: string): string {
  return path.resolve(repoRoot).replace(/[^a-zA-Z0-9]/g, '-');
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const rec = block as Record<string, unknown>;
      if (typeof rec.text === 'string' && rec.text.trim()) {
        parts.push(rec.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function isBoilerplateUserPrompt(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t.startsWith('<environment_context>') || t.startsWith('<turn_aborted>') || t.startsWith('# AGENTS.md')) {
    return true;
  }
  if (t.startsWith('<INSTRUCTIONS>') || t.startsWith('<system-reminder>')) return true;
  return false;
}

/**
 * Layer 2a: Reads recent Claude Code local session transcripts strictly for `repoRoot`.
 */
export function readClaudeProjectSessions(
  repoRoot: string,
  options: { homeDir?: string; maxSessions?: number } = {},
): ExternalSessionExcerpt[] {
  const home = options.homeDir ?? os.homedir();
  const maxSessions = options.maxSessions ?? 2;
  const projectDir = path.join(home, '.claude', 'projects', encodeClaudeProjectSlug(repoRoot));
  if (!fs.existsSync(projectDir)) return [];

  let files: Array<{ full: string; name: string; mtimeMs: number }>;
  try {
    files = fs
      .readdirSync(projectDir)
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => {
        const full = path.join(projectDir, name);
        return { full, name, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, maxSessions);
  } catch {
    return [];
  }

  const excerpts: ExternalSessionExcerpt[] = [];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(file.full, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const userMessages: string[] = [];
      let lastAssistantMessage: string | undefined;

      for (const line of lines.slice(-200)) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const msg = parsed.message as { role?: unknown; content?: unknown } | undefined;
        const role = typeof msg?.role === 'string' ? msg.role : typeof parsed.type === 'string' ? parsed.type : '';
        const text = extractTextFromContent(msg?.content ?? parsed.content).trim();
        if (!text) continue;
        if (role === 'user' && !isBoilerplateUserPrompt(text)) {
          userMessages.push(compactText(text, 220));
        } else if (role === 'assistant') {
          lastAssistantMessage = compactText(text, 360);
        }
      }

      if (userMessages.length > 0 || lastAssistantMessage) {
        excerpts.push({
          source: 'claude',
          sessionId: file.name.replace(/\.jsonl$/, ''),
          updatedAt: new Date(file.mtimeMs).toISOString(),
          cwd: path.resolve(repoRoot),
          userMessages: userMessages.slice(-4),
          lastAssistantMessage,
        });
      }
    } catch {
      // skip unreadable file
    }
  }
  return excerpts;
}

function collectJsonlFiles(dir: string, maxDepth: number, depth = 0): Array<{ full: string; mtimeMs: number }> {
  if (!fs.existsSync(dir) || depth > maxDepth) return [];
  const results: Array<{ full: string; mtimeMs: number }> = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsonlFiles(full, maxDepth, depth + 1));
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        results.push({ full, mtimeMs: fs.statSync(full).mtimeMs });
      } catch {
        // ignore
      }
    }
  }
  return results;
}

/**
 * Layer 2b: Reads recent Codex CLI local rollout sessions whose `session_meta.payload.cwd`
 * strictly belongs to `repoRoot`.
 */
export function readCodexProjectSessions(
  repoRoot: string,
  options: { homeDir?: string; maxSessions?: number; maxScanFiles?: number } = {},
): ExternalSessionExcerpt[] {
  const home = options.homeDir ?? os.homedir();
  const maxSessions = options.maxSessions ?? 2;
  const maxScanFiles = options.maxScanFiles ?? 40;
  const sessionsRoot = path.join(home, '.codex', 'sessions');
  if (!fs.existsSync(sessionsRoot)) return [];

  const files = collectJsonlFiles(sessionsRoot, 4)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxScanFiles);

  const excerpts: ExternalSessionExcerpt[] = [];
  for (const file of files) {
    if (excerpts.length >= maxSessions) break;
    try {
      const raw = fs.readFileSync(file.full, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      if (lines.length === 0) continue;

      let sessionCwd: string | undefined;
      let sessionId = path.basename(file.full, '.jsonl');
      for (const firstLine of lines.slice(0, 5)) {
        try {
          const obj = JSON.parse(firstLine) as {
            type?: string;
            cwd?: string;
            payload?: { cwd?: string; id?: string };
          };
          if (obj.type === 'session_meta') {
            sessionCwd = obj.payload?.cwd ?? obj.cwd;
            if (obj.payload?.id) sessionId = obj.payload.id;
            break;
          }
        } catch {
          // ignore
        }
      }

      if (!belongsToWorkspace(sessionCwd, repoRoot)) continue;

      const userMessages: string[] = [];
      let lastAssistantMessage: string | undefined;
      for (const line of lines.slice(-250)) {
        let obj: {
          type?: string;
          payload?: { type?: string; role?: string; content?: unknown };
        };
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (obj.type !== 'response_item' || obj.payload?.type !== 'message') continue;
        const text = extractTextFromContent(obj.payload.content).trim();
        if (!text) continue;
        if (obj.payload.role === 'user' && !isBoilerplateUserPrompt(text)) {
          userMessages.push(compactText(text, 220));
        } else if (obj.payload.role === 'assistant') {
          lastAssistantMessage = compactText(text, 360);
        }
      }

      if (userMessages.length > 0 || lastAssistantMessage) {
        excerpts.push({
          source: 'codex',
          sessionId,
          updatedAt: new Date(file.mtimeMs).toISOString(),
          cwd: sessionCwd,
          userMessages: userMessages.slice(-4),
          lastAssistantMessage,
        });
      }
    } catch {
      // skip unreadable rollout
    }
  }
  return excerpts;
}

/**
 * Layer 2c: Reads recent Google Antigravity local brain transcripts strictly associated
 * with `repoRoot` (verified via exact workspace path boundary match in the transcript).
 */
export function readAntigravityProjectSessions(
  repoRoot: string,
  options: { homeDir?: string; maxSessions?: number; maxScanDirs?: number } = {},
): ExternalSessionExcerpt[] {
  const home = options.homeDir ?? os.homedir();
  const maxSessions = options.maxSessions ?? 2;
  const maxScanDirs = options.maxScanDirs ?? 25;
  const brainDir = path.join(home, '.gemini', 'antigravity-cli', 'brain');
  if (!fs.existsSync(brainDir)) return [];

  const resolvedRoot = path.resolve(repoRoot);
  const boundaryRe = new RegExp(
    `${resolvedRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[/\\\\"'\\s):,]|$)`,
  );

  let convTranscripts: Array<{ id: string; full: string; mtimeMs: number }> = [];
  try {
    for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const transcript = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(transcript)) continue;
      convTranscripts.push({
        id: entry.name,
        full: transcript,
        mtimeMs: fs.statSync(transcript).mtimeMs,
      });
    }
  } catch {
    return [];
  }

  convTranscripts = convTranscripts.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxScanDirs);

  const excerpts: ExternalSessionExcerpt[] = [];
  for (const item of convTranscripts) {
    if (excerpts.length >= maxSessions) break;
    try {
      const raw = fs.readFileSync(item.full, 'utf8');
      if (!boundaryRe.test(raw)) continue;

      const lines = raw.split('\n').filter(Boolean);
      const userMessages: string[] = [];
      let lastAssistantMessage: string | undefined;

      for (const line of lines.slice(-200)) {
        let obj: { type?: string; source?: string; content?: unknown; response?: unknown };
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const rawText =
          typeof obj.response === 'string'
            ? obj.response.trim()
            : typeof obj.content === 'string'
              ? obj.content.trim()
              : '';
        if (!rawText) continue;
        if (obj.type === 'USER_INPUT') {
          const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(rawText);
          const cleaned = (reqMatch ? reqMatch[1] : rawText).trim();
          if (cleaned && !isBoilerplateUserPrompt(cleaned)) {
            userMessages.push(compactText(cleaned, 220));
          }
        } else if (
          obj.source === 'MODEL' &&
          (obj.type === 'PLANNER_RESPONSE' || obj.type === 'GENERIC') &&
          !rawText.startsWith('Created At:')
        ) {
          lastAssistantMessage = compactText(rawText, 360);
        }
      }

      if (userMessages.length > 0 || lastAssistantMessage) {
        excerpts.push({
          source: 'antigravity',
          sessionId: item.id,
          updatedAt: new Date(item.mtimeMs).toISOString(),
          cwd: resolvedRoot,
          userMessages: userMessages.slice(-4),
          lastAssistantMessage,
        });
      }
    } catch {
      // skip unreadable transcript
    }
  }
  return excerpts;
}

export interface SessionContinuityToolDeps {
  repoRoot: string;
  getDb: () => TaskForgeDatabase;
  gitService: GitService;
  homeDir?: string;
}

export async function buildRecoveredContextReport(
  deps: SessionContinuityToolDeps,
  requestedSources: ContinuitySource[] = ['taskforge', 'claude', 'codex', 'antigravity'],
): Promise<string> {
  const sources = new Set<ContinuitySource>(requestedSources);
  const sections: string[] = [];

  if (sources.has('taskforge')) {
    const tfLines: string[] = [];
    const handoff = readHandoffSnapshot(deps.repoRoot);
    if (handoff) {
      tfLines.push(handoff);
    }

    const db = deps.getDb();
    try {
      const runRepo = new RunRepository(db);
      const goalRepo = new GoalRepository(db);
      const runs = runRepo.listAll().slice(0, 5);
      if (runs.length > 0) {
        tfLines.push(
          'SQLite runs:',
          ...runs.map((r) => {
            const goal = r.goalId ? goalRepo.get(r.goalId)?.description : undefined;
            return `- ${r.id} [${r.status}]${goal ? ` — ${compactText(goal, 120)}` : ''}`;
          }),
        );
      }
    } catch {
      // ignore
    }

    const memory = loadProjectMemory(deps.repoRoot);
    if (memory.length > 0) {
      tfLines.push(
        'Project memory (.taskforge/memory.md):',
        ...memory.slice(-6).map((m) => `- [${m.category}] ${compactText(m.text, 160)}`),
      );
    }

    if (await deps.gitService.isGitRepo()) {
      const branches = (await deps.gitService.listLocalBranches(deps.repoRoot).catch(() => [])).filter((b) =>
        b.startsWith('taskforge/'),
      );
      if (branches.length > 0) {
        tfLines.push(`TaskForge git branches: ${branches.slice(0, 8).join(', ')}`);
      }
      const recentLog = (
        await deps.gitService.exec(['log', '-n', '5', '--oneline'], deps.repoRoot).catch(() => '')
      ).trim();
      if (recentLog) {
        tfLines.push(`Recent git commits:\n${recentLog}`);
      }
    }

    if (tfLines.length > 0) {
      sections.push(`## TaskForge Native State\n${tfLines.join('\n\n')}`);
    }
  }

  const external: ExternalSessionExcerpt[] = [];
  if (sources.has('claude')) {
    external.push(...readClaudeProjectSessions(deps.repoRoot, { homeDir: deps.homeDir }));
  }
  if (sources.has('codex')) {
    external.push(...readCodexProjectSessions(deps.repoRoot, { homeDir: deps.homeDir }));
  }
  if (sources.has('antigravity')) {
    external.push(...readAntigravityProjectSessions(deps.repoRoot, { homeDir: deps.homeDir }));
  }

  for (const item of external) {
    const label =
      item.source === 'claude'
        ? 'Claude Code'
        : item.source === 'codex'
          ? 'Codex CLI'
          : 'Google Antigravity';
    const lines = [
      `## ${label} (session ${item.sessionId.slice(0, 12)} · ${item.updatedAt})`,
      ...(item.userMessages.length > 0
        ? ['Recent user requests:', ...item.userMessages.map((u) => `- ${u}`)]
        : []),
      ...(item.lastAssistantMessage ? [`Last reply: ${item.lastAssistantMessage}`] : []),
    ];
    sections.push(lines.join('\n'));
  }

  if (sections.length === 0) {
    return `No prior session context found for ${deps.repoRoot} across: ${[...sources].join(', ')}.`;
  }
  return sections.join('\n\n');
}

export function createSessionContinuityTools(deps: SessionContinuityToolDeps): ToolDefinition[] {
  const recoverTool: ToolDefinition = {
    name: 'recover_session_context',
    description:
      'Recover prior work context strictly for the current workspace from TaskForge native state (.taskforge/handoff.md, SQLite runs, memory.md, git branches) AND recent local sessions of Claude Code, Codex CLI, and Google Antigravity. Use this whenever the user asks to continue/resume where they left off across tools or after a restart.',
    risk: 'read',
    parameters: {
      type: 'object',
      properties: {
        sources: {
          type: 'array',
          description:
            'Optional subset of sources to inspect: ["taskforge", "claude", "codex", "antigravity"] (default: all).',
          items: {
            type: 'string',
            enum: ['taskforge', 'claude', 'codex', 'antigravity'],
          },
        },
      },
    },
    async execute(args) {
      const valid = new Set<ContinuitySource>(['taskforge', 'claude', 'codex', 'antigravity']);
      const requested = Array.isArray(args.sources)
        ? args.sources.filter((s): s is ContinuitySource => typeof s === 'string' && valid.has(s as ContinuitySource))
        : (['taskforge', 'claude', 'codex', 'antigravity'] as ContinuitySource[]);
      const report = await buildRecoveredContextReport(
        deps,
        requested.length > 0 ? requested : ['taskforge', 'claude', 'codex', 'antigravity'],
      );
      return { ok: true, output: report };
    },
  };

  return [recoverTool];
}
