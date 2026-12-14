import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REMINDER_LEAD_MS, showsOnReminder, toReminder, toSchedule, toTodo } from '../src/tasks';
import { reminder } from '../src/widgets/reminder';
import { makeTask } from './fake-db';

// Shanghai noon, so the 3×24h window and the "already past" checks are fixed.
const NOW = new Date('2026-11-10T12:00:00+08:00');

describe('reminder card membership', () => {
  // One record per situation the card has to get right. `type` is only a label.
  const cases = [
    { id: 'open', title: '截止前未完成', type: 'Task', done: 0 as const, due: '2026-11-12T09:00:00+08:00', onCard: true },
    { id: 'struck', title: '截止前已完成', type: 'Reminder', done: 1 as const, due: '2026-11-12T18:00:00+08:00', onCard: true },
    { id: 'late', title: '已过期未完成', type: 'Reading', done: 0 as const, due: '2026-11-09T09:00:00+08:00', onCard: true },
    { id: 'gone', title: '已完成且已过期', type: 'Task', done: 1 as const, due: '2026-11-09T09:00:00+08:00', onCard: false },
    { id: 'nodue', title: '没有 Due', type: 'Reminder', done: 0 as const, due: null, onCard: false },
    { id: 'far', title: '还没进入窗口', type: 'Task', done: 0 as const, due: '2026-11-14T12:00:00+08:00', onCard: false },
    { id: 'as-task', title: 'Task 有 Due', type: 'Task', done: 0 as const, due: '2026-11-11T09:00:00+08:00', onCard: true },
    { id: 'as-rem', title: 'Reminder 有 Due', type: 'Reminder', done: 0 as const, due: '2026-11-11T10:00:00+08:00', onCard: true },
    { id: 'as-read', title: 'Reading 有 Due', type: 'Reading', done: 0 as const, due: '2026-11-11T11:00:00+08:00', onCard: true },
  ];

  const tasks = cases.map((c) => makeTask({
    id: c.id,
    title: c.title,
    type: c.type,
    done: c.done,
    status: c.done ? 'Done' : 'Inbox',
    due: c.due,
  }));

  it('shows any type inside the lead, including finished and overdue unfinished', () => {
    const items = toReminder(tasks, NOW).items;
    expect(items.map((item) => item.id)).toEqual([
      'late', 'as-task', 'as-rem', 'as-read', 'open', 'struck',
    ]);
    expect(items.find((item) => item.id === 'open')).toMatchObject({ done: false, title: '截止前未完成' });
    expect(items.find((item) => item.id === 'struck')).toMatchObject({ done: true, title: '截止前已完成' });
    expect(items.find((item) => item.id === 'late')).toMatchObject({ done: false, title: '已过期未完成' });
  });

  it('leaves out done-and-overdue, no due, and dues that have not entered the lead', () => {
    const ids = toReminder(tasks, NOW).items.map((item) => item.id);
    expect(ids).not.toContain('gone');
    expect(ids).not.toContain('nodue');
    expect(ids).not.toContain('far');
  });

  it('includes the instant 3×24h out and excludes one millisecond later', () => {
    const edge = new Date(NOW.getTime() + REMINDER_LEAD_MS).toISOString();
    const beyond = new Date(NOW.getTime() + REMINDER_LEAD_MS + 1).toISOString();
    expect(showsOnReminder(edge, 0, NOW)).toBe(true);
    expect(showsOnReminder(beyond, 0, NOW)).toBe(false);
    expect(toReminder([
      makeTask({ id: 'edge', title: 'Edge', due: edge }),
      makeTask({ id: 'beyond', title: 'Beyond', due: beyond }),
    ], NOW).items.map((item) => item.id)).toEqual(['edge']);
  });

  it('keeps a finished row until the due instant, then drops it; overdue unfinished stays', () => {
    const nowIso = new Date(NOW.getTime()).toISOString();
    const justPast = new Date(NOW.getTime() - 1).toISOString();
    expect(showsOnReminder(nowIso, 1, NOW)).toBe(true);
    expect(showsOnReminder(justPast, 1, NOW)).toBe(false);
    expect(showsOnReminder(justPast, 0, NOW)).toBe(true);
  });

  it('does not let a due put the same record on 今日安排', () => {
    const onlyDue = makeTask({
      id: 'same',
      title: '写周报',
      due: '2026-11-12T09:00:00+08:00',
      plan_date: '2026-11-11',
    });
    expect(toTodo([onlyDue], NOW).items.map((item) => item.id)).toEqual(['same']);
    expect(toReminder([onlyDue], NOW).items.map((item) => item.id)).toEqual(['same']);
    expect(toSchedule([onlyDue], NOW)).toEqual({ events: [], planned: [] });
  });
});

describe('reminder card paint', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('strikes through a finished title that is still inside the window', () => {
    const html = reminder.render({
      items: [{ id: 'struck', title: '截止前已完成', due: '2026-11-12T18:00:00+08:00', done: true }],
    });
    expect(html).toContain('class="w-todo is-done"');
    expect(html).toContain('截止前已完成');
    expect(html).not.toContain('已过期');
  });

  it('leaves an unfinished in-window title unstruck', () => {
    const html = reminder.render({
      items: [{ id: 'open', title: '截止前未完成', due: '2026-11-12T09:00:00+08:00', done: false }],
    });
    expect(html).toContain('截止前未完成');
    expect(html).not.toContain('is-done');
    expect(html).not.toContain('已过期');
  });

  it('labels an overdue unfinished row 已过期 and does not strike it', () => {
    const html = reminder.render({
      items: [{ id: 'late', title: '已过期未完成', due: '2026-11-09T09:00:00+08:00', done: false }],
    });
    expect(html).toContain('>已过期<');
    expect(html).toContain('已过期未完成');
    expect(html).not.toContain('is-done');
  });

  it('omits a finished row whose due has passed', () => {
    const html = reminder.render({
      items: [{ id: 'gone', title: '已完成且已过期', due: '2026-11-09T09:00:00+08:00', done: true }],
    });
    expect(html).not.toContain('已完成且已过期');
    expect(html).toContain('近 3 天没有要盯的截止');
  });

  it('omits a row with no due and a due that has not entered the window', () => {
    const html = reminder.render({
      items: [
        { id: 'nodue', title: '没有 Due', due: null, done: false },
        { id: 'far', title: '还没进入窗口', due: '2026-11-14T12:00:00+08:00', done: false },
      ],
    });
    expect(html).not.toContain('没有 Due');
    expect(html).not.toContain('还没进入窗口');
  });

  it('paints Task, Reminder, and Reading rows the server already admitted', () => {
    const html = reminder.render({
      items: [
        { id: 'as-task', title: 'Task 有 Due', due: '2026-11-11T09:00:00+08:00', done: false },
        { id: 'as-rem', title: 'Reminder 有 Due', due: '2026-11-11T10:00:00+08:00', done: false },
        { id: 'as-read', title: 'Reading 有 Due', due: '2026-11-11T11:00:00+08:00', done: true },
      ],
    });
    expect(html).toContain('Task 有 Due');
    expect(html).toContain('Reminder 有 Due');
    expect(html).toContain('Reading 有 Due');
    expect(html).toContain('class="w-todo is-done"');
  });

  it('strikes the title through the shared is-done rule', () => {
    const css = readFileSync(resolve('src/styles/global.css'), 'utf8');
    expect(css).toMatch(/\.w-todo\.is-done \.w-todo-title\s*\{[^}]*text-decoration:\s*line-through/);
  });
});
