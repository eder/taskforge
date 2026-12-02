import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { colors, theme } from '../theme.js';
import { TerminalViewport } from '../terminal-viewport.js';
import { SlashMenu, type SlashCommandItem } from '../slash-menu.js';
import { SPINNER_FRAMES } from '../live-ticker.js';
import {
  completeFileMentionAtCursor,
  listRepositoryFiles,
} from '../file-mention-completer.js';

export interface V2StatusSnapshot {
  branch: string;
  model: string;
  effort?: string;
  autoApprove: boolean;
  awaitingApproval: boolean;
  totalTokens: number;
  cacheHitPct: number;
  apiSeverity: 'ok' | 'warn' | 'high';
  workerSeverity: 'ok' | 'warn' | 'high';
  workerDispatches: number;
}

export interface V2InteractiveLoopCallbacks {
  repoRoot: string;
  commands: SlashCommandItem[];
  getStatusSnapshot: () => Promise<V2StatusSnapshot> | V2StatusSnapshot;
  renderBanner: () => Promise<string>;
  handleInput: (line: string, abortSignal?: AbortSignal) => Promise<string>;
  onClose: () => void;
}

function fmtCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/**
 * Formats live coordinator/worker progress lines with modern agent-CLI styling
 * (colored bullets, tool badges, task trees, and status glyphs).
 */
export function formatV2ProgressLine(rawLine: string): string {
  const trimmed = rawLine.trim();
  if (!trimmed) return '';

  // Tool call progress: `⚙ read_file path="foo.ts"`
  if (trimmed.startsWith('⚙ ')) {
    const rest = trimmed.slice(2).trim();
    const spaceIdx = rest.indexOf(' ');
    const toolName = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    const args = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1);
    return `  ${colors.cyan}●${colors.reset} ${colors.bold}${toolName}${colors.reset}${args ? ` ${colors.dim}${args}${colors.reset}` : ''}`;
  }

  // Scheduler task progress lines `[T1-...] ...`
  if (/^\[(?:T\d+|TASK-)[^\]]+\]/.test(trimmed)) {
    const normalized = trimmed.replace(/^\[(T\d+[^\]]*)\]/, '[TASK-$1]');
    return theme.formatProgressMessage(normalized).replace('[TASK-', '[');
  }

  if (trimmed.startsWith('⚡')) {
    return `  ${colors.brand}⚡${colors.reset} ${colors.bold}${trimmed.slice(1).trim()}${colors.reset}`;
  }
  if (trimmed.startsWith('✔')) {
    return `  ${colors.green}✔${colors.reset} ${trimmed.slice(1).trim()}`;
  }
  if (trimmed.startsWith('✖')) {
    return `  ${colors.red}✖${colors.reset} ${colors.red}${trimmed.slice(1).trim()}${colors.reset}`;
  }
  if (trimmed.startsWith('⚠')) {
    return `  ${colors.yellow}⚠${colors.reset} ${colors.yellow}${trimmed.slice(1).trim()}${colors.reset}`;
  }
  if (trimmed.startsWith('▶')) {
    return `  ${colors.cyan}▶${colors.reset} ${trimmed.slice(1).trim()}`;
  }
  if (trimmed.startsWith('↻')) {
    return `  ${colors.brandLight}↻${colors.reset} ${trimmed.slice(1).trim()}`;
  }
  if (trimmed.startsWith('🧭')) {
    return `  ${colors.brand}🧭${colors.reset} ${colors.lightGray}${trimmed.slice(2).trim()}${colors.reset}`;
  }

  return `  ${colors.dim}${trimmed}${colors.reset}`;
}

/**
 * Builds the 2-line bottom footer panel rendered right above the persistent prompt
 * (subtle divider + live workspace/model/cache/health status bar OR live animated spinner).
 */
export function buildV2FooterPanel(options: {
  cols: number;
  snapshot: V2StatusSnapshot;
  busy?: {
    startedAt: number;
    frameIndex: number;
    activity: string;
  };
  fileHint?: string;
}): string[] {
  const width = Math.max(30, Math.min(options.cols - 2, 92));
  const divider = ` ${colors.darkGray}${'─'.repeat(width)}${colors.reset}`;

  if (options.busy) {
    const spinner = SPINNER_FRAMES[options.busy.frameIndex % SPINNER_FRAMES.length];
    const secs = Math.max(0, Math.floor((Date.now() - options.busy.startedAt) / 1000));
    const elapsed = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, '0')}s`;
    const maxActLen = Math.max(20, width - 34);
    const cleanAct = options.busy.activity.replace(/\s+/g, ' ').trim();
    const shortAct = cleanAct.length > maxActLen ? `${cleanAct.slice(0, maxActLen - 3)}...` : cleanAct;
    const statusLine =
      `  ${colors.brand}${spinner}${colors.reset} ${colors.bold}Working${colors.reset} ${colors.dim}(${elapsed})${colors.reset}` +
      (shortAct ? ` ${colors.dim}·${colors.reset} ${colors.cyan}${shortAct}${colors.reset}` : '') +
      `  ${colors.darkGray}(Ctrl+C cancel)${colors.reset}`;
    return [divider, statusLine];
  }

  const s = options.snapshot;
  const parts: string[] = [
    `${colors.brand}✦${colors.reset} ${colors.cyan}${s.branch}${colors.reset}`,
    `${colors.lightGray}${s.model}${colors.reset}${s.effort ? `${colors.dim} (${s.effort})${colors.reset}` : ''}`,
  ];
  if (s.autoApprove) {
    parts.push(`${colors.yellow}⚡ auto${colors.reset}`);
  }
  if (s.totalTokens > 0) {
    parts.push(
      `${colors.dim}${fmtCompactTokens(s.totalTokens)} tok · ${s.cacheHitPct}% cache${colors.reset}`,
    );
  }
  if (s.apiSeverity === 'high' || s.workerSeverity === 'high') {
    parts.push(`${colors.red}⚠ sessão muito longa (/compact)${colors.reset}`);
  } else if (s.apiSeverity === 'warn' || s.workerSeverity === 'warn') {
    parts.push(`${colors.yellow}⚠ sessão longa (/compact)${colors.reset}`);
  }

  const leftBar = `  ${parts.join(` ${colors.darkGray}·${colors.reset} `)}`;
  // eslint-disable-next-line no-control-regex
  const visualLen = (str: string) => str.replace(/\x1b\[[0-9;]*m/g, '').length;
  const maxCols = Math.max(30, options.cols - 1);

  if (options.fileHint) {
    const right = `  ${colors.darkGray}│${colors.reset}  ${colors.cyan}${options.fileHint}${colors.reset}`;
    if (visualLen(leftBar) + visualLen(right) <= maxCols) {
      return [divider, `${leftBar}${right}`];
    }
  } else {
    const fullHint = `  ${colors.darkGray}│${colors.reset}  ${colors.darkGray}/ menu · #file · Shift+Enter${colors.reset}`;
    const shortHint = `  ${colors.darkGray}│${colors.reset}  ${colors.darkGray}/ menu${colors.reset}`;
    if (visualLen(leftBar) + visualLen(fullHint) <= maxCols) {
      return [divider, `${leftBar}${fullHint}`];
    }
    if (visualLen(leftBar) + visualLen(shortHint) <= maxCols) {
      return [divider, `${leftBar}${shortHint}`];
    }
  }

  return [divider, leftBar];
}

/**
 * Modern full-viewport interactive terminal controller for TaskForge v2.
 * Inspired by Claude Code / OpenAI Codex / Google Antigravity CLIs:
 *  - Persistent bottom composer anchored via TerminalViewport (scrollable history above)
 *  - Live dropdown SlashMenu on `/` with ↑/↓/Tab/Enter/Esc
 *  - `#file` repository path Tab autocomplete
 *  - Bracketed paste collapsing large pastes into compact cyan pills
 *  - Animated live spinner + elapsed timer + activity status bar while executing
 */
export class V2TerminalUI {
  public readonly viewport: TerminalViewport;
  public readonly slashMenu: SlashMenu;
  private busyState?: { startedAt: number; frameIndex: number; activity: string };
  private spinnerTimer?: NodeJS.Timeout;
  private latestSnapshot: V2StatusSnapshot = {
    branch: 'no-git',
    model: 'coordinator',
    autoApprove: false,
    awaitingApproval: false,
    totalTokens: 0,
    cacheHitPct: 0,
    apiSeverity: 'ok',
    workerSeverity: 'ok',
    workerDispatches: 0,
  };
  private currentBuffer = '';
  private currentCursor = 0;
  private fileHint?: string;

  constructor(
    private readonly inStream: Readable,
    private readonly outStream: Writable,
    commands: SlashCommandItem[],
    interactiveOverride?: boolean,
  ) {
    this.viewport = new TerminalViewport(outStream, { interactive: interactiveOverride });
    this.slashMenu = new SlashMenu(outStream, commands);
  }

  public get isInteractive(): boolean {
    return this.viewport.isInteractive;
  }

  public writeProgress(line: string): void {
    const formatted = formatV2ProgressLine(line);
    if (!formatted) return;
    if (this.busyState) {
      this.busyState.activity = line.trim();
    }
    if (this.isInteractive) {
      this.viewport.writeUpper(formatted);
      this.redrawFooter();
    } else {
      this.outStream.write(`${formatted}\n`);
    }
  }

  public writeOutput(content: string): void {
    if (!content) return;
    if (this.isInteractive) {
      this.viewport.writeUpper(content);
    } else {
      this.outStream.write(`${content}\n`);
    }
  }

  public startSpinner(initialActivity = 'Thinking...'): void {
    this.busyState = {
      startedAt: Date.now(),
      frameIndex: 0,
      activity: initialActivity,
    };
    if (!this.isInteractive) return;
    this.redrawFooter();
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    this.spinnerTimer = setInterval(() => {
      if (!this.busyState) return;
      this.busyState.frameIndex++;
      this.redrawFooter();
    }, 90);
    this.spinnerTimer.unref?.();
  }

  public stopSpinner(): void {
    this.busyState = undefined;
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
    if (this.isInteractive) {
      this.redrawFooter();
    }
  }

  public updateSnapshot(snapshot: V2StatusSnapshot): void {
    this.latestSnapshot = snapshot;
    const badge = snapshot.awaitingApproval
      ? 'approve'
      : snapshot.autoApprove
        ? `${snapshot.model} · auto`
        : snapshot.model;
    this.viewport.setModeBadge(badge);
    if (this.isInteractive) {
      this.redrawFooter();
    }
  }

  private redrawFooter(): void {
    if (!this.isInteractive) return;
    if (this.slashMenu.isOpen) {
      // Let SlashMenu sit cleanly flush right above the input line without colliding with the 2-line status bar.
      this.viewport.renderInputLine(this.currentBuffer, this.currentCursor, '', []);
      this.slashMenu.render();
      return;
    }
    const panel = buildV2FooterPanel({
      cols: this.viewport.cols,
      snapshot: this.latestSnapshot,
      busy: this.busyState,
      fileHint: this.fileHint,
    });
    this.viewport.renderInputLine(this.currentBuffer, this.currentCursor, '', panel);
  }

  public async runLoop(callbacks: V2InteractiveLoopCallbacks): Promise<void> {
    const inAny = this.inStream as Readable & {
      setRawMode?: (mode: boolean) => void;
      resume?: () => void;
      pause?: () => void;
    };

    this.viewport.init();
    this.updateSnapshot(await callbacks.getStatusSnapshot());
    const banner = await callbacks.renderBanner();
    this.viewport.writeUpper(banner);

    if (typeof inAny.setRawMode === 'function') {
      try {
        inAny.setRawMode(true);
      } catch {
        /* ignore */
      }
    }
    inAny.resume?.();
    readline.emitKeypressEvents(this.inStream);

    const history: string[] = [];
    let historyIndex = -1;
    let savedInput = '';
    let isRunning = false;
    let activeAbort: AbortController | undefined;
    let closed = false;
    let pendingResolve: ((line: string | null) => void) | null = null;

    let isPasting = false;
    let pastingBuffer = '';
    const pasteStore = new Map<string, string>();
    let pasteIdCounter = 0;

    const insertPastedText = (rawText: string) => {
      const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const lines = normalized.split('\n');
      if (lines.length >= 3 || (lines.length >= 2 && normalized.length >= 60) || normalized.length >= 150) {
        pasteIdCounter++;
        const placeholder =
          lines.length > 1
            ? `[Pasted text #${pasteIdCounter} +${lines.length} lines]`
            : `[Pasted text #${pasteIdCounter} +${normalized.length} chars]`;
        pasteStore.set(placeholder, normalized);
        this.currentBuffer =
          this.currentBuffer.slice(0, this.currentCursor) +
          placeholder +
          this.currentBuffer.slice(this.currentCursor);
        this.currentCursor += placeholder.length;
      } else {
        this.currentBuffer =
          this.currentBuffer.slice(0, this.currentCursor) +
          normalized +
          this.currentBuffer.slice(this.currentCursor);
        this.currentCursor += normalized.length;
      }
    };

    const expandPasteTokens = (text: string): string => {
      let result = text;
      for (const [placeholder, content] of pasteStore.entries()) {
        result = result.split(placeholder).join(content);
      }
      return result;
    };

    const syncSlashMenu = (isBackspace = false) => {
      this.fileHint = undefined;
      if (this.currentBuffer.startsWith('/') && !this.currentBuffer.includes(' ')) {
        const res = this.slashMenu.update(this.currentBuffer, isBackspace);
        if (res.autoCompleted) {
          this.currentBuffer = res.autoCompleted;
          this.currentCursor = this.currentBuffer.length;
        }
      } else {
        this.slashMenu.close();
      }
      this.redrawFooter();
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeAbort?.abort(new Error('Session closed'));
      this.stopSpinner();
      this.slashMenu.close();
      this.viewport.cleanup();
      this.inStream.removeListener('keypress', onKeypress);
      if (typeof inAny.setRawMode === 'function') {
        try {
          inAny.setRawMode(false);
        } catch {
          /* ignore */
        }
      }
      try {
        inAny.pause?.();
      } catch {
        /* ignore */
      }
      callbacks.onClose();
    };

    const onKeypress = (str: string | undefined, key: readline.Key | undefined) => {
      if (closed) return;

      // Bracketed paste handling
      if (str && str.includes('\x1b[200~') && str.includes('\x1b[201~')) {
        // eslint-disable-next-line no-control-regex
        insertPastedText(str.replace(/\x1b\[20[01]~/g, ''));
        this.redrawFooter();
        return;
      }
      if (
        key?.name === 'paste-start' ||
        key?.sequence === '\x1b[200~' ||
        str === '\x1b[200~' ||
        (str && str.startsWith('\x1b[200~'))
      ) {
        isPasting = true;
        // eslint-disable-next-line no-control-regex
        pastingBuffer = str && str.startsWith('\x1b[200~') ? str.replace(/\x1b\[200~/g, '') : '';
        return;
      }
      if (
        key?.name === 'paste-end' ||
        key?.sequence === '\x1b[201~' ||
        str === '\x1b[201~' ||
        (str && str.includes('\x1b[201~'))
      ) {
        isPasting = false;
        if (str && str.includes('\x1b[201~')) {
          // eslint-disable-next-line no-control-regex
          pastingBuffer += str.replace(/\x1b\[20[01]~/g, '');
        }
        if (pastingBuffer.length > 0) {
          insertPastedText(pastingBuffer);
          pastingBuffer = '';
        }
        this.redrawFooter();
        return;
      }
      if (isPasting) {
        if (key?.name === 'return' || key?.name === 'enter' || str === '\n' || str === '\r') {
          pastingBuffer += '\n';
          return;
        }
        if (str) {
          // eslint-disable-next-line no-control-regex
          pastingBuffer += str.replace(/\x1b\[20[01]~/g, '');
        }
        return;
      }

      // Ctrl+C: cancel active turn, clear buffer, or exit gracefully
      if (key?.ctrl && key?.name === 'c') {
        if (isRunning && activeAbort) {
          activeAbort.abort(new Error('Interrupted by user'));
          this.stopSpinner();
          this.viewport.writeUpper(`\n  ${colors.yellow}▲ Interrupted by user.${colors.reset}\n`);
          this.redrawFooter();
          return;
        }
        if (this.currentBuffer.length > 0) {
          this.currentBuffer = '';
          this.currentCursor = 0;
          this.slashMenu.close();
          this.redrawFooter();
          return;
        }
        this.viewport.writeUpper(`\n  ${colors.brand}✦${colors.reset} Goodbye!\n`);
        cleanup();
        const res = pendingResolve;
        pendingResolve = null;
        res?.(null);
        return;
      }

      // Ctrl+D on empty buffer exits cleanly
      if (key?.ctrl && key?.name === 'd') {
        if (this.currentBuffer.length === 0) {
          this.viewport.writeUpper(`\n  ${colors.brand}✦${colors.reset} Goodbye!\n`);
          cleanup();
          const res = pendingResolve;
          pendingResolve = null;
          res?.(null);
          return;
        }
        if (this.currentCursor < this.currentBuffer.length) {
          this.currentBuffer =
            this.currentBuffer.slice(0, this.currentCursor) +
            this.currentBuffer.slice(this.currentCursor + 1);
          syncSlashMenu(false);
        }
        return;
      }

      if (isRunning) return;

      // Return / Enter
      if (
        key?.name === 'return' ||
        key?.name === 'enter' ||
        str === '\r' ||
        str === '\n' ||
        (key?.ctrl && key?.name === 'j')
      ) {
        if (key?.shift || key?.meta) {
          this.currentBuffer =
            this.currentBuffer.slice(0, this.currentCursor) +
            '\n' +
            this.currentBuffer.slice(this.currentCursor);
          this.currentCursor++;
          this.redrawFooter();
          return;
        }

        if (this.slashMenu.isOpen) {
          const selected = this.slashMenu.getSelected();
          if (selected && (this.currentBuffer === '/' || !this.currentBuffer.includes(' '))) {
            this.currentBuffer = selected.cmd;
          }
          this.slashMenu.close();
        }

        const rawSubmitted = this.currentBuffer;
        const submitted = expandPasteTokens(rawSubmitted);
        this.currentBuffer = '';
        this.currentCursor = 0;
        this.fileHint = undefined;
        historyIndex = -1;
        savedInput = '';

        if (rawSubmitted.trim()) {
          history.push(rawSubmitted);
        }

        // Echo styled user message in upper scrollback
        const userLines = rawSubmitted.split('\n');
        const echoLines = userLines.map((l, idx) =>
          idx === 0
            ? `${colors.brand}❯${colors.reset} ${colors.white}${colors.bold}${l}${colors.reset}`
            : `  ${colors.white}${l}${colors.reset}`,
        );
        this.viewport.writeUpper(`\n${echoLines.join('\n')}`);
        this.redrawFooter();

        const res = pendingResolve;
        pendingResolve = null;
        res?.(submitted);
        return;
      }

      // Raw multiline paste fallback (without bracketed paste markers)
      if (str && str.length > 1 && (str.includes('\n') || str.includes('\r')) && !key?.ctrl && !key?.meta) {
        insertPastedText(str);
        this.redrawFooter();
        return;
      }

      // SlashMenu navigation (↑ / ↓ / Tab / Esc)
      if (this.slashMenu.isOpen && key) {
        if (key.name === 'up') {
          this.slashMenu.selectPrev();
          return;
        }
        if (key.name === 'down') {
          this.slashMenu.selectNext();
          return;
        }
        if (key.name === 'tab') {
          const selected = this.slashMenu.getSelected();
          if (selected) {
            this.currentBuffer = selected.cmd;
            this.currentCursor = this.currentBuffer.length;
            this.slashMenu.close();
            this.redrawFooter();
          }
          return;
        }
        if (key.name === 'escape') {
          this.slashMenu.close();
          this.redrawFooter();
          return;
        }
      }

      // `#file` Tab autocomplete
      if (!this.slashMenu.isOpen && key?.name === 'tab' && this.currentBuffer.length > 0) {
        const completion = completeFileMentionAtCursor(
          this.currentBuffer,
          this.currentCursor,
          listRepositoryFiles(callbacks.repoRoot),
        );
        if (completion) {
          this.currentBuffer = completion.nextBuffer;
          this.currentCursor = completion.nextCursor;
          this.fileHint =
            completion.matches.length > 1
              ? `Files: ${completion.matches.slice(0, 3).join(', ')}${completion.matches.length > 3 ? ` (+${completion.matches.length - 3})` : ''}`
              : undefined;
          this.redrawFooter();
          return;
        }
      }

      // Editing & cursor movement
      if (key?.name === 'backspace') {
        if (this.currentCursor > 0) {
          const before = this.currentBuffer.slice(0, this.currentCursor);
          const pasteMatch = before.match(/(\[Pasted text #\d+ \+\d+ (?:lines|chars)\])$/);
          const deleteLen = pasteMatch ? pasteMatch[1].length : 1;
          this.currentBuffer =
            this.currentBuffer.slice(0, this.currentCursor - deleteLen) +
            this.currentBuffer.slice(this.currentCursor);
          this.currentCursor -= deleteLen;
          syncSlashMenu(true);
        }
        return;
      }

      if (key?.name === 'delete') {
        if (this.currentCursor < this.currentBuffer.length) {
          this.currentBuffer =
            this.currentBuffer.slice(0, this.currentCursor) +
            this.currentBuffer.slice(this.currentCursor + 1);
          syncSlashMenu(false);
        }
        return;
      }

      if (key?.name === 'left') {
        if (this.currentCursor > 0) {
          this.currentCursor--;
          this.redrawFooter();
        }
        return;
      }

      if (key?.name === 'right') {
        if (this.currentCursor < this.currentBuffer.length) {
          this.currentCursor++;
          this.redrawFooter();
        }
        return;
      }

      if (key?.name === 'home' || (key?.ctrl && key?.name === 'a')) {
        this.currentCursor = 0;
        this.redrawFooter();
        return;
      }

      if (key?.name === 'end' || (key?.ctrl && key?.name === 'e')) {
        this.currentCursor = this.currentBuffer.length;
        this.redrawFooter();
        return;
      }

      if (key?.ctrl && key?.name === 'u') {
        this.currentBuffer = this.currentBuffer.slice(this.currentCursor);
        this.currentCursor = 0;
        syncSlashMenu(true);
        return;
      }

      if (key?.ctrl && key?.name === 'w') {
        const before = this.currentBuffer.slice(0, this.currentCursor).replace(/\S+\s*$/, '');
        this.currentBuffer = before + this.currentBuffer.slice(this.currentCursor);
        this.currentCursor = before.length;
        syncSlashMenu(true);
        return;
      }

      // Command history ↑ / ↓
      if (key?.name === 'up') {
        if (history.length > 0) {
          if (historyIndex === -1) {
            savedInput = this.currentBuffer;
            historyIndex = history.length - 1;
          } else if (historyIndex > 0) {
            historyIndex--;
          }
          this.currentBuffer = history[historyIndex];
          this.currentCursor = this.currentBuffer.length;
          syncSlashMenu(false);
        }
        return;
      }

      if (key?.name === 'down') {
        if (historyIndex !== -1) {
          if (historyIndex < history.length - 1) {
            historyIndex++;
            this.currentBuffer = history[historyIndex];
          } else {
            historyIndex = -1;
            this.currentBuffer = savedInput;
          }
          this.currentCursor = this.currentBuffer.length;
          syncSlashMenu(false);
        }
        return;
      }

      if (key?.name === 'escape') {
        this.fileHint = undefined;
        this.redrawFooter();
        return;
      }

      // Printable character input
      if (str && !key?.ctrl && !key?.meta && str >= ' ') {
        this.currentBuffer =
          this.currentBuffer.slice(0, this.currentCursor) +
          str +
          this.currentBuffer.slice(this.currentCursor);
        this.currentCursor += str.length;
        syncSlashMenu(false);
      }
    };

    this.inStream.on('keypress', onKeypress);

    try {
      while (!closed) {
        const line = await new Promise<string | null>((resolve) => {
          pendingResolve = resolve;
        });
        if (line === null) break;

        isRunning = true;
        activeAbort = new AbortController();
        const isSlashShortcut = line.trim().startsWith('/') || line.trim().startsWith('!');
        if (!isSlashShortcut && line.trim()) {
          this.startSpinner('Thinking...');
        }

        try {
          const reply = await callbacks.handleInput(line, activeAbort.signal);
          this.stopSpinner();
          if (reply) {
            this.viewport.writeUpper(`\n${reply}\n`);
          }
          this.updateSnapshot(await callbacks.getStatusSnapshot());
          if (reply === 'Session closed.') {
            break;
          }
        } catch (err) {
          this.stopSpinner();
          const msg = err instanceof Error ? err.message : String(err);
          this.viewport.writeUpper(`\n  ${colors.red}✖ ${msg}${colors.reset}\n`);
          this.updateSnapshot(await callbacks.getStatusSnapshot());
        } finally {
          isRunning = false;
          activeAbort = undefined;
          this.redrawFooter();
        }
      }
    } finally {
      cleanup();
    }
  }
}
