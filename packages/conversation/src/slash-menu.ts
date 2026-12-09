import type { Writable } from 'node:stream';
import { colors } from './theme.js';

export interface SlashCommandItem {
  cmd: string;
  desc: string;
}

export const SLASH_COMMANDS: SlashCommandItem[] = [
  { cmd: '/help', desc: 'Show shortcuts and usage tips' },
  { cmd: '/plan', desc: 'Show the durable plan, or /plan <goal> to inspect and plan without workspace edits' },
  { cmd: '/code', desc: 'Switch to implementation mode, or /code <goal> to start work' },
  { cmd: '/mode', desc: 'Show or change the session mode: plan | code' },
  { cmd: '/sessions', desc: 'List saved work sessions' },
  { cmd: '/new', desc: 'Start an independent session: /new [title]' },
  { cmd: '/resume', desc: 'Resume a saved session: /resume <id>' },
  { cmd: '/fork', desc: 'Branch this conversation into a new session: /fork [title]' },
  { cmd: '/agents', desc: 'Inspect available coding agents, 4h load & active Coordinator brain' },
  { cmd: '/health', desc: 'Inspect Coordinator brain, coding agents, Git workspace & database health' },
  { cmd: '/dash', desc: 'Render the TaskForge Control Plane status dashboard' },
  { cmd: '/model', desc: 'Show or switch Coordinator model live (e.g. /model gpt-5.4-nano or /model gpt-5.4)' },
  { cmd: '/effort', desc: 'Set Coordinator reasoning effort live (none | low | medium | high) to tune speed & cost' },
  { cmd: '/cost', desc: 'Show session token usage, prompt-cache hit rate, and estimated USD cost' },
  { cmd: '/runs', desc: 'List recent multi-agent worktree runs' },
  { cmd: '/recover', desc: 'Recover project context from TaskForge, Claude, Codex, and Antigravity' },
  { cmd: '/auto', desc: 'Toggle auto-approve; /auto workflow for scoped runs and local apply' },
  { cmd: '/memory', desc: 'View or curate durable project lessons & conventions (.taskforge/memory.md)' },
  { cmd: '/undo', desc: 'Undo latest local write_file or applied run; /undo local or /undo run to choose' },
  { cmd: '/compact', desc: 'Semantically compact coordinator history (preserves decisions, cuts tokens)' },
  { cmd: '/clear', desc: 'Reset conversation history and session approvals' },
  { cmd: '/exit', desc: 'Quit TaskForge' },
];

export class SlashMenu {
  public isOpen = false;
  public selectedIndex = 0;
  public scrollOffset = 0;
  public matches: SlashCommandItem[] = [];
  public menuHeight = 0;
  private readonly isInteractive: boolean;
  private rows: number;
  private cols: number;

  constructor(
    private outStream: Writable,
    private commands: SlashCommandItem[] = SLASH_COMMANDS,
  ) {
    const streamAny = outStream as unknown as { isTTY?: boolean; rows?: number; columns?: number };
    this.isInteractive = Boolean(
      streamAny.isTTY &&
      process.stdin.isTTY &&
      typeof streamAny.rows === 'number' &&
      streamAny.rows > 10 &&
      outStream === process.stdout,
    );
    this.rows = streamAny.rows || 24;
    this.cols = streamAny.columns || 80;
  }

  public update(line: string, isBackspace = false): { autoCompleted?: string } {
    if (!line.startsWith('/') || line.includes(' ')) {
      this.close();
      return {};
    }

    const search = line.trim().toLowerCase();
    this.matches = this.commands.filter((c) => c.cmd.startsWith(search));

    if (this.matches.length === 0) {
      this.close();
      return {};
    }

    this.isOpen = true;
    if (this.selectedIndex >= this.matches.length) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
    }

    // Autocomplete unique match when user typed more than just "/" and did not press backspace
    let autoCompleted: string | undefined;
    if (
      !isBackspace &&
      this.matches.length === 1 &&
      line.length > 1 &&
      line !== this.matches[0].cmd
    ) {
      autoCompleted = this.matches[0].cmd;
    }

    this.render();
    return { autoCompleted };
  }

  public selectNext() {
    if (!this.isOpen || this.matches.length === 0) return;
    this.selectedIndex = (this.selectedIndex + 1) % this.matches.length;
    this.render();
  }

  public selectPrev() {
    if (!this.isOpen || this.matches.length === 0) return;
    this.selectedIndex = (this.selectedIndex - 1 + this.matches.length) % this.matches.length;
    this.render();
  }

  public getSelected(): SlashCommandItem | undefined {
    if (!this.isOpen || this.matches.length === 0) return undefined;
    return this.matches[this.selectedIndex];
  }

  public close() {
    if (!this.isOpen && this.menuHeight === 0) return;
    this.clear();
    this.isOpen = false;
    this.matches = [];
    this.selectedIndex = 0;
    this.scrollOffset = 0;
  }

  public render() {
    if (!this.isInteractive) return;

    const streamAny = this.outStream as unknown as { rows?: number; columns?: number };
    this.rows = streamAny.rows || 24;
    this.cols = streamAny.columns || 80;

    const maxVisible = Math.max(1, Math.min(6, this.matches.length));
    const boxHeight = maxVisible + 2;

    // Clear previous menu if dimensions changed
    if (this.menuHeight > 0 && this.menuHeight !== boxHeight) {
      this.clear();
    }

    // Keep selectedIndex visible within scroll window
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + maxVisible) {
      this.scrollOffset = this.selectedIndex - maxVisible + 1;
    }

    // Place menu directly above persistent bottom input line (which sits at rows)
    const startRow = Math.max(1, this.rows - boxHeight);

    // Save cursor position
    this.outStream.write('\x1b7');

    const totalWidth = Math.min(this.cols - 4, 68);
    const innerWidth = totalWidth - 2;

    // Top border
    const title = '✦ Commands';
    const topBarLen = Math.max(0, innerWidth - title.length - 4);
    const topBorder = `${colors.brand}╭── ${colors.bold}${title}${colors.reset}${colors.brand} ${'─'.repeat(topBarLen)}╮${colors.reset}`;
    this.outStream.write(`\x1b[${startRow};1H\x1b[2K ${topBorder}`);

    // Render command items
    for (let i = 0; i < maxVisible; i++) {
      const itemIndex = this.scrollOffset + i;
      const item = this.matches[itemIndex];
      const isSelected = itemIndex === this.selectedIndex;
      const row = startRow + 1 + i;

      if (!item) {
        this.outStream.write(`\x1b[${row};1H\x1b[2K`);
        continue;
      }

      const marker = isSelected ? `${colors.green}❯${colors.reset}` : ' ';
      const desc = item.desc;

      const cmdFormatted = isSelected
        ? `${colors.bold}${colors.cyan}${item.cmd.padEnd(11)}${colors.reset}`
        : `${colors.cyan}${item.cmd.padEnd(11)}${colors.reset}`;

      const maxDescLen = Math.max(10, innerWidth - 18);
      const truncatedDesc = desc.length > maxDescLen ? `${desc.slice(0, maxDescLen - 1)}…` : desc;
      const descPadded = truncatedDesc.padEnd(maxDescLen);

      const descFormatted = isSelected
        ? `${colors.bold}${colors.white}${descPadded}${colors.reset}`
        : `${colors.darkGray}${descPadded}${colors.reset}`;

      this.outStream.write(
        `\x1b[${row};1H\x1b[2K ${colors.brand}│${colors.reset}  ${marker} ${cmdFormatted} ${descFormatted} ${colors.brand}│${colors.reset}`,
      );
    }

    // Bottom border with navigation hints
    const bottomRow = startRow + boxHeight - 1;
    const hint = '↑/↓ browse • Tab complete • Esc close';
    const bottomBarLen = Math.max(0, innerWidth - hint.length - 4);
    const bottomBorder = `${colors.brand}╰── ${colors.dim}${hint}${colors.reset}${colors.brand} ${'─'.repeat(bottomBarLen)}╯${colors.reset}`;
    this.outStream.write(`\x1b[${bottomRow};1H\x1b[2K ${bottomBorder}`);

    // Restore cursor position in readline prompt
    this.outStream.write('\x1b8');

    this.menuHeight = boxHeight;
  }

  public clear() {
    if (!this.isInteractive || this.menuHeight === 0) return;
    const streamAny = this.outStream as unknown as { rows?: number };
    const rows = streamAny.rows || 24;
    const startRow = Math.max(1, rows - this.menuHeight);

    this.outStream.write('\x1b7');
    for (let i = 0; i < this.menuHeight; i++) {
      this.outStream.write(`\x1b[${startRow + i};1H\x1b[2K`);
    }
    this.outStream.write('\x1b8');
    this.menuHeight = 0;
  }
}
