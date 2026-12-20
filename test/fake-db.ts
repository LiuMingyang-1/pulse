// In-memory D1 fake for route/unit tests. Dispatches on the SQL text — every
// statement src/worker.ts and src/tasks.ts issue is handled here, so tests
// exercise real bind positions and row flow rather than stubbed returns.
import type { TaskRow } from '../src/tasks';

export interface FakeWidgetRow {
  id: string;
  title: string;
  data: string;
  updated_at: string;
  source: string | null;
}

type StoredTask = TaskRow & { type: string; status: string };

export function makeTask(partial: Partial<StoredTask> & Pick<TaskRow, 'id' | 'title'>): StoredTask {
  return {
    type: 'Task',
    status: 'Inbox',
    done: 0,
    due: null,
    priority: 'P2',
    plan_date: null,
    scheduled_start: null,
    scheduled_end: null,
    notes: '',
    project: null,
    tags: null,
    calendar_event_id: null,
    completed_at: null,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    ...partial,
  };
}

export function fakeDb(
  init: { tasks?: StoredTask[]; widgets?: FakeWidgetRow[] } = {},
  hooks: { beforeWrite?: (sql: string, tasks: StoredTask[]) => void } = {},
) {
  const tasks = [...(init.tasks ?? [])];
  const widgets = [...(init.widgets ?? [])];

  // Real SQLite enforces NOT NULL — the fake must too, or a bad write path
  // sails through tests and dies as a 500 in prod.
  const REQUIRED = ['title', 'type', 'status', 'priority'] as const;
  function checkConstraints(t: StoredTask) {
    for (const c of REQUIRED) {
      if (t[c] === null || t[c] === undefined) {
        throw new Error(`NOT NULL constraint failed: tasks.${c}`);
      }
    }
  }

  function runSelect(sql: string, binds: unknown[]): unknown[] {
    const taskSelect = sql.match(/^SELECT ([\s\S]+?) FROM tasks (ORDER BY datetime\(created_at\)|WHERE id = \?)$/);
    if (taskSelect) {
      const rows = taskSelect[2].startsWith('WHERE')
        ? tasks.filter((t) => t.id === binds[0])
        : [...tasks].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      if (taskSelect[1] === '*') return rows;
      const cols = taskSelect[1].split(',').map((c) => c.trim() as keyof StoredTask);
      return rows.map((t) => Object.fromEntries(cols.map((c) => [c, t[c]])));
    }
    if (/^SELECT \* FROM widgets ORDER BY id/.test(sql)) {
      return [...widgets].sort((a, b) => (a.id < b.id ? -1 : 1));
    }
    if (/^SELECT \* FROM widgets WHERE id/.test(sql)) {
      return widgets.filter((w) => w.id === binds[0]);
    }
    if (/^SELECT data FROM widgets WHERE id/.test(sql)) {
      const w = widgets.find((x) => x.id === binds[0]);
      return w ? [{ data: w.data }] : [];
    }
    if (/^SELECT title FROM widgets WHERE id/.test(sql)) {
      const w = widgets.find((x) => x.id === binds[0]);
      return w ? [{ title: w.title }] : [];
    }
    throw new Error(`fakeDb: unhandled SELECT: ${sql}`);
  }

  // Mirror toggleTask's CASE-WHEN semantics: binds are
  // [done, done, stamp, (note, note)?, updated_at, id].
  function runToggle(sql: string, binds: unknown[]): number {
    if (binds[1] !== binds[0] || /\b(?:type|status)\b/.test(sql)) {
      throw new Error('fakeDb: toggle flag binds diverged');
    }
    const id = binds[binds.length - 1];
    const t = tasks.find((x) => x.id === id);
    if (!t) return 0;
    const done = binds[0] === 1;
    if (t.done === 0 && done) t.completed_at = binds[2] as string;
    t.done = done ? 1 : 0;
    t.updated_at = binds[binds.length - 2] as string;
    checkConstraints(t);
    return 1;
  }

  // UPDATE tasks SET title=? … updated_at=? WHERE id = ? AND updated_at = ?
  // — binds are [columns, id, expected_updated_at]; the optimistic-concurrency
  // clause must apply, or the retry path goes untested.
  function runUpdate(cols: string[], binds: unknown[]): number {
    const id = binds[binds.length - 2];
    const expected = binds[binds.length - 1];
    const t = tasks.find((x) => x.id === id);
    if (!t || t.updated_at !== expected) return 0;
    cols.forEach((c, i) => {
      (t as Record<string, unknown>)[c] = binds[i];
    });
    checkConstraints(t);
    return 1;
  }

  function runWrite(sql: string, binds: unknown[]): number {
    // Concurrency injection point — mutate rows here to simulate a write
    // landing between the caller's SELECT and this statement.
    hooks.beforeWrite?.(sql, tasks);
    if (/^UPDATE tasks SET\s+done/.test(sql)) {
      const changed = runToggle(sql, binds);
      if (changed && /notes = CASE/.test(sql)) {
        if (binds[3] !== binds[4]) throw new Error('fakeDb: note binds diverged');
        const t = tasks.find((x) => x.id === binds[binds.length - 1]);
        const note = binds[3] as string;
        t!.notes = t!.notes === '' ? note : `${t!.notes}\n${note}`;
      }
      return changed;
    }
    const update = sql.match(/^UPDATE tasks SET ([\s\S]+?) WHERE id = \? AND updated_at = \?$/);
    if (update) return runUpdate(update[1].split(',').map((c) => c.trim().split('=')[0]), binds);
    const insert = sql.match(/^INSERT INTO tasks \(([^)]+)\)/);
    if (insert) {
      const row: Record<string, unknown> = { type: 'Task', status: 'Inbox' };
      insert[1].split(',').forEach((c, i) => (row[c.trim()] = binds[i]));
      checkConstraints(row as unknown as StoredTask);
      tasks.push(row as unknown as StoredTask);
      return 1;
    }
    if (/^DELETE FROM tasks/.test(sql)) {
      const i = tasks.findIndex((x) => x.id === binds[0]);
      if (i < 0) return 0;
      tasks.splice(i, 1);
      return 1;
    }
    if (/^INSERT INTO widgets/.test(sql)) {
      const [id, title, data, updated_at, source] = binds as string[];
      const i = widgets.findIndex((w) => w.id === id);
      const row = { id, title, data, updated_at, source };
      if (i < 0) widgets.push(row);
      else widgets[i] = row;
      return 1;
    }
    throw new Error(`fakeDb: unhandled write: ${sql}`);
  }

  const db = {
    prepare(sql: string) {
      let binds: unknown[] = [];
      const stmt = {
        bind(...b: unknown[]) {
          binds = b;
          return stmt;
        },
        async first<T>() {
          return (runSelect(sql, binds)[0] ?? null) as T;
        },
        async all<T>() {
          return { results: runSelect(sql, binds) as T[] };
        },
        async run() {
          return { meta: { changes: runWrite(sql, binds) } };
        },
      };
      return stmt;
    },
  };

  return { db: db as unknown as D1Database, tasks, widgets };
}
