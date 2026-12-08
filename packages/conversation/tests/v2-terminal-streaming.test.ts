import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { V2TerminalUI, buildV2FooterPanel } from '../src/v2/terminal-ui.js';

// eslint-disable-next-line no-control-regex
const plain = (value: string) => value.replace(/\x1b\[[0-9;]*m/g, '');
const instances: V2TerminalUI[] = [];

function terminal(interactive = true) {
  const input = new PassThrough();
  const output = Object.assign(new PassThrough(), { columns: 100, rows: 32, isTTY: interactive });
  let written = '';
  output.on('data', (data) => { written += data.toString(); });
  const ui = new V2TerminalUI(input, output, [], interactive);
  instances.push(ui);
  const upper = vi.spyOn(ui.viewport, 'writeUpper');
  const panel = vi.spyOn(ui.viewport, 'renderInputLine');
  return {
    ui, upper, panel,
    output: () => written,
    transcript: () => plain(upper.mock.calls.map(([content]) => content).join('\n')),
    footer: () => plain((panel.mock.calls.at(-1)?.[3] ?? []).join('\n')),
  };
}

afterEach(() => {
  for (const ui of instances.splice(0)) { ui.stopSpinner(); ui.viewport.cleanup(); }
  vi.restoreAllMocks();
});

describe('visible coordinator streaming', () => {
  it('shows partial text immediately above the composer and commits the final line once', () => {
    const t = terminal();
    t.ui.startSpinner();
    t.ui.onTextDelta('Hello ');
    expect(t.footer()).toContain('Hello ');
    expect(t.transcript()).toBe('');
    t.ui.onTextDelta('world');
    expect(t.footer()).toContain('Hello world');
    expect(t.ui.consumeStreamedResponse('Hello world')).toBe('');
    expect(t.transcript()).toBe('Hello world');
    t.ui.stopSpinner();
    expect(t.transcript().match(/Hello world/g)).toHaveLength(1);
    expect(t.footer()).not.toContain('Hello world');
  });

  it('preserves Markdown headers and fenced code across token and line boundaries', () => {
    const t = terminal();
    const response = '# Result\n```ts\nconst value = 1;\n```\nDone';
    t.ui.onTextDelta('# Res');
    t.ui.onTextDelta('ult\n```ts\nconst value =');
    expect(t.transcript()).toContain('✦ Result');
    expect(t.footer()).toContain('│  const value =');
    t.ui.onTextDelta(' 1;\n```\nDone');
    expect(t.ui.consumeStreamedResponse(response)).toBe('');
    expect(t.transcript()).toContain('│  const value = 1;');
    expect(t.transcript().match(/const value = 1;/g)).toHaveLength(1);
    expect(t.transcript()).toContain('╰');
    expect(t.transcript().endsWith('Done')).toBe(true);
  });

  it('deduplicates a streamed approval preamble after reads in the same tool batch', () => {
    const t = terminal();
    t.ui.onTextDelta('I will inspect and then edit.');
    t.ui.writeProgress('⚙ read_file path="a.ts"');
    t.ui.writeProgress('⚙ git_inspect action="status"');
    expect(t.ui.consumeStreamedResponse('I will inspect and then edit.')).toBe('');
    expect(t.transcript().match(/I will inspect and then edit\./g)).toHaveLength(1);
    t.ui.stopSpinner();
    // Enter approval starts a fresh continuation without an initial spinner.
    t.ui.onTextDelta('The edit is ready.');
    expect(t.footer()).toContain('The edit is ready.');
    expect(t.ui.consumeStreamedResponse('The edit is ready.')).toBe('');
    expect(t.transcript().match(/The edit is ready\./g)).toHaveLength(1);
  });

  it('starts a fresh model response after tools without treating its final text as the old preamble', () => {
    const t = terminal();
    t.ui.onTextDelta('Inspecting now.');
    t.ui.writeProgress('⚙ read_file path="a.ts"');
    t.ui.onTextDelta('Result: all good.');
    expect(t.ui.consumeStreamedResponse('Result: all good.\n\nContext warning.')).toBe('Context warning.');
    expect(t.transcript().match(/Inspecting now\./g)).toHaveLength(1);
    expect(t.transcript().match(/Result: all good\./g)).toHaveLength(1);
  });

  it('preserves interrupted text while still displaying a distinct error', () => {
    const t = terminal();
    t.ui.onTextDelta('Partial answer');
    t.ui.stopSpinner();
    expect(t.transcript()).toContain('Partial answer');
    expect(t.ui.consumeStreamedResponse('Aborted by user.')).toBe('Aborted by user.');
    expect(t.transcript().match(/Partial answer/g)).toHaveLength(1);
  });

  it('streams pipe output without ANSI control sequences or a duplicated final response', () => {
    const t = terminal(false);
    t.ui.onTextDelta('Hello ');
    expect(t.output()).toBe('Hello ');
    t.ui.onTextDelta('world');
    expect(t.ui.consumeStreamedResponse('Hello world')).toBe('');
    t.ui.stopSpinner();
    expect(t.output()).toBe('Hello world\n');
  });

  it('keeps partial previews bounded on narrow terminals and reports session mode and plan progress', () => {
    const t = terminal();
    t.ui.viewport.cols = 40;
    t.ui.viewport.rows = 18;
    t.ui.onTextDelta('A long partial response '.repeat(30));
    const lines = t.panel.mock.calls.at(-1)?.[3] ?? [];
    expect(lines.length).toBeLessThanOrEqual(5);
    const status = plain(buildV2FooterPanel({ cols: 100, snapshot: {
      branch: 'main', model: 'test', autoApprove: false, awaitingApproval: false,
      totalTokens: 0, cacheHitPct: 0, apiSeverity: 'ok', workerSeverity: 'ok', workerDispatches: 0,
      sessionTitle: 'Authentication', mode: 'plan', plan: { completed: 1, total: 3, current: 'Design' },
    } }).join('\n'));
    expect(status).toContain('Authentication');
    expect(status).toContain('plan');
    expect(status).toContain('1/3');
  });
});
