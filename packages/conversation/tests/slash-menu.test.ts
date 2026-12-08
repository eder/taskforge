import { describe, it, expect } from 'vitest';
import { PassThrough } from 'node:stream';
import { SlashMenu, SLASH_COMMANDS } from '../src/slash-menu.js';
import { V2_SLASH_MENU_ITEMS } from '../src/v2/agentic-shell.js';

describe('SlashMenu (TaskForge v2)', () => {
  it('opens and lists all v2 commands when typing "/"', () => {
    const out = new PassThrough();
    const menu = new SlashMenu(out);

    const res = menu.update('/');
    expect(menu.isOpen).toBe(true);
    expect(menu.matches.length).toBe(SLASH_COMMANDS.length);
    expect(res.autoCompleted).toBeUndefined();
    expect(menu.getSelected()?.cmd).toBe('/help');
  });

  it('autocompletes unique match when typing "/ex" or "/hea"', () => {
    const out = new PassThrough();
    const menu = new SlashMenu(out);

    const exitRes = menu.update('/ex');
    expect(menu.isOpen).toBe(true);
    expect(menu.matches.length).toBe(1);
    expect(menu.matches[0].cmd).toBe('/exit');
    expect(exitRes.autoCompleted).toBe('/exit');

    const healthRes = menu.update('/hea');
    expect(menu.isOpen).toBe(true);
    expect(menu.matches.length).toBe(1);
    expect(menu.matches[0].cmd).toBe('/health');
    expect(healthRes.autoCompleted).toBe('/health');
  });

  it('filters multiple matches without autocompleting when prefix is ambiguous (e.g. "/c")', () => {
    const out = new PassThrough();
    const menu = new SlashMenu(out);

    const res = menu.update('/c');
    expect(menu.isOpen).toBe(true);
    expect(menu.matches.length).toBeGreaterThan(1);
    expect(res.autoCompleted).toBeUndefined();
    const commands = menu.matches.map((m) => m.cmd);
    expect(commands).toContain('/cost');
    expect(commands).toContain('/compact');
    expect(commands).toContain('/clear');
  });

  it('does not force autocomplete on backspace', () => {
    const out = new PassThrough();
    const menu = new SlashMenu(out);

    const res = menu.update('/exi', true);
    expect(menu.isOpen).toBe(true);
    expect(menu.matches.length).toBe(1);
    expect(menu.matches[0].cmd).toBe('/exit');
    expect(res.autoCompleted).toBeUndefined();
  });

  it('navigates up and down with wrap-around', () => {
    const out = new PassThrough();
    const menu = new SlashMenu(out);

    menu.update('/c');
    const total = menu.matches.length;
    expect(menu.selectedIndex).toBe(0);

    menu.selectNext();
    expect(menu.selectedIndex).toBe(1);

    menu.selectPrev();
    expect(menu.selectedIndex).toBe(0);

    menu.selectPrev();
    expect(menu.selectedIndex).toBe(total - 1);

    menu.selectNext();
    expect(menu.selectedIndex).toBe(0);
  });

  it('closes cleanly when command contains a space or does not start with "/"', () => {
    const out = new PassThrough();
    const menu = new SlashMenu(out);

    menu.update('/model');
    expect(menu.isOpen).toBe(true);

    menu.update('/model gpt-5.4');
    expect(menu.isOpen).toBe(false);
    expect(menu.matches.length).toBe(0);

    menu.update('regular message');
    expect(menu.isOpen).toBe(false);
  });

  it('exposes the full TaskForge v2 operational command set synchronized with AgenticShell', () => {
    expect(SLASH_COMMANDS).toEqual(V2_SLASH_MENU_ITEMS);
    const commands = SLASH_COMMANDS.map((item) => item.cmd);
    for (const expected of [
      '/help',
      '/plan',
      '/code',
      '/mode',
      '/sessions',
      '/new',
      '/resume',
      '/fork',
      '/agents',
      '/health',
      '/dash',
      '/model',
      '/effort',
      '/cost',
      '/runs',
      '/recover',
      '/auto',
      '/undo',
      '/compact',
      '/clear',
      '/exit',
    ]) {
      expect(commands).toContain(expected);
    }
  });
});
