import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveSafeWorkspacePath } from '@taskforge/shared';
import { RepositoryIndexer } from '@taskforge/workspace';
import type { ToolDefinition, ToolExecutionOutput } from './types.js';

const MAX_OUTPUT = 2_400;
const clean = (value: string) => value.replace(/[\r\n\t]/g, ' ');
function format(lines: string[]): string {
  const out: string[] = [];
  let length = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = clean(lines[i]);
    const more = lines.length - i - 1;
    const suffix = more ? '... (+' + (more + 1) + ' more)' : '';
    if (length + line.length + 1 + suffix.length > MAX_OUTPUT) {
      if (suffix && length + suffix.length <= MAX_OUTPUT) out.push(suffix);
      break;
    }
    out.push(line);
    length += line.length + 1;
  }
  return out.join('\n').slice(0, MAX_OUTPUT);
}

export function createCodeGraphTools(): ToolDefinition[] {
  return [{
    name: 'code_graph_query',
    description: 'Query the local deterministic code graph (SQLite BM25 + import/re-export edges). Actions: search ranks files and tests; affected finds reverse blast radius; file inspects symbols/edges; path finds shortest dependency chain.',
    risk: 'read',
    parallelSafe: false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['search', 'affected', 'file', 'path'], description: 'Graph query action.' },
        query: { type: 'string', description: 'Search terms or engineering objective.' },
        path: { type: 'string', description: 'Workspace-relative file.' },
        targetPath: { type: 'string', description: 'Second file for path action.' },
        maxDepth: { type: 'integer', description: 'Graph hops: 1-3 for affected, 1-6 for path.' },
        limit: { type: 'integer', description: 'Number of results, 1-15.' },
        includeTests: { type: 'boolean', description: 'Include test files in results.' },
      },
    },
    validateArgs(args) {
      if (!['search', 'affected', 'file', 'path'].includes(String(args.action))) return 'Invalid graph action.';
      if (args.action === 'search' && (typeof args.query !== 'string' || args.query.trim().length < 2 || args.query.length > 500)) return 'search requires a 2-500 character query.';
      if (args.action !== 'search' && (typeof args.path !== 'string' || !args.path.trim())) return 'A file path is required.';
      if (args.action === 'path' && (typeof args.targetPath !== 'string' || !args.targetPath.trim())) return 'targetPath is required.';
      if (args.maxDepth !== undefined && (!Number.isInteger(args.maxDepth) || Number(args.maxDepth) < 1 || Number(args.maxDepth) > 6)) return 'maxDepth must be an integer 1-6.';
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 15)) return 'limit must be an integer 1-15.';
      if (args.includeTests !== undefined && typeof args.includeTests !== 'boolean') return 'includeTests must be boolean.';
      return undefined;
    },
    async execute(args, ctx): Promise<ToolExecutionOutput> {
      if (ctx.abortSignal?.aborted) return { ok: false, output: 'Code graph query cancelled.' };
      const root = fs.existsSync(ctx.repoRoot) ? fs.realpathSync(ctx.repoRoot) : path.resolve(ctx.repoRoot);
      const safe = (value: unknown): string => {
        if (typeof value !== 'string') throw new Error('Invalid path.');
        const abs = resolveSafeWorkspacePath(root, value);
        return path.relative(root, abs).split(path.sep).join('/');
      };
      let indexer: RepositoryIndexer | undefined;
      try {
        const source = args.action === 'search' ? undefined : safe(args.path);
        const target = args.action === 'path' ? safe(args.targetPath) : undefined;
        if (source && (source.startsWith('..') || path.isAbsolute(source))) throw new Error('Path outside repository.');
        indexer = new RepositoryIndexer(root);
        const stats = indexer.index();
        if (ctx.abortSignal?.aborted) return { ok: false, output: 'Code graph query cancelled.' };
        const limit = args.limit as number | undefined;
        const depth = args.maxDepth as number | undefined;
        if (args.action === 'search') {
          const context = indexer.buildContextForGoal(args.query as string, { limit: limit ?? 6 });
          const matches = args.includeTests === true
            ? indexer.search(args.query as string, { limit: limit ?? 6, includeTests: true })
            : context.matches;
          const lines = ['Code Graph Search (' + JSON.stringify(args.query) + ', ' + stats.indexedFiles + ' indexed files):'];
          for (const [i, hit] of matches.entries()) {
            lines.push((i + 1) + '. ' + hit.path + ' [score ' + hit.score + ']');
            if (hit.symbols.length) lines.push('  symbols: ' + hit.symbols.slice(0, 5).join(', '));
            if (hit.importedBy.length) lines.push('  importedBy: ' + hit.importedBy.slice(0, 3).join(', '));
            if (hit.relatedTests.length) lines.push('  tests: ' + hit.relatedTests.slice(0, 3).join(', '));
          }
          lines.push('Suggested disjoint scopes: ' + (context.suggestedScopes.join(', ') || 'none'));
          lines.push('Related tests: ' + (context.relatedTests.join(', ') || 'none'));
          return { ok: true, output: format(lines), data: { indexedFiles: stats.indexedFiles } };
        }
        const file = indexer.inspectFile(source!, { maxDepth: depth, limit: limit ?? 12 });
        if (!file) return { ok: false, output: 'File is not in the indexed graph: ' + source };
        if (args.action === 'file') return {
          ok: true,
          output: format([
            'File: ' + file.path,
            'Scope: ' + file.scopeGlob,
            'Symbols: ' + (file.symbols.join(', ') || 'none'),
            'Imports: ' + (file.imports.join(', ') || 'none'),
            'Reexports: ' + (file.reexports.join(', ') || 'none'),
            'Imported by: ' + (file.importedBy.join(', ') || 'none'),
            'Related tests: ' + (file.relatedTests.join(', ') || 'none'),
          ]),
        };
        if (args.action === 'affected') {
          const affected = indexer.getAffected(source!, {
            maxDepth: Math.min(3, depth ?? 2), limit: limit ?? 12,
            includeTests: args.includeTests as boolean | undefined,
          });
          const scopes = new Set([file.scopeGlob]);
          const lines = ['Blast radius for ' + source + ':'];
          for (const hit of affected) {
            const parts = hit.path.split('/');
            scopes.add(parts[0] === 'packages' || parts[0] === 'apps' ? parts.slice(0, 2).join('/') + '/**' : parts.slice(0, -1).join('/') + '/**');
            lines.push('- [hop ' + hit.distance + ', ' + hit.edgeKind + (hit.isTest ? ', test' : '') + '] ' + hit.path + (hit.via ? ' via ' + hit.via : ''));
          }
          lines.push('Suggested scopes: ' + [...scopes].sort().join(', '));
          lines.push('Related tests: ' + (file.relatedTests.join(', ') || 'none'));
          return { ok: true, output: format(lines) };
        }
        const found = indexer.findDependencyPath(source!, target!, depth ?? 5);
        if (!found) return { ok: false, output: 'No dependency path found between ' + source + ' and ' + target };
        return { ok: true, output: format(['Dependency path (' + found.direction + '):', ...found.chain.map((edge) => edge.from + ' -[' + edge.edgeKind + ']-> ' + edge.to)]) };
      } catch (error) {
        return { ok: false, output: 'Code graph error: ' + (error instanceof Error ? error.message : String(error)).slice(0, 300) };
      } finally {
        indexer?.close();
      }
    },
  }];
}
