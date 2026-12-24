import { constants, closeSync, fstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { WriteResource } from './config.js';
import { NetBoxError } from './netbox.js';
import type { MutationOutcome } from './netbox.js';

export type ChangePlan = {
  change_id: string;
  target: string;
  resource: WriteResource;
  operation: 'create' | 'update';
  object_id: number | null;
  display: string | null;
  etag: string | null;
  current_values: Record<string, unknown> | null;
  data: Record<string, unknown>;
  reason: string;
  changelog_message: string;
  expires_at: string;
};

type Action = 'proposed' | 'approved' | 'applying' | MutationOutcome['status'];
type Event = { at: string; state: Action; details: Record<string, unknown> };

export class ChangeStore {
  private readonly db: DatabaseSync;

  constructor(path: string, create = true) {
    const flags = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (create ? constants.O_CREAT : 0);
    const fd = openSync(path, flags, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
        throw new Error('NETBOX_AUDIT_DB must be a regular file accessible only to its owner.');
      }
    } finally {
      closeSync(fd);
    }

    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS plans (
          id TEXT PRIMARY KEY,
          document TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS events (
          sequence INTEGER PRIMARY KEY,
          plan_id TEXT NOT NULL REFERENCES plans(id),
          at TEXT NOT NULL,
          state TEXT NOT NULL,
          details TEXT NOT NULL,
          UNIQUE (plan_id, state)
        ) STRICT;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private append(id: string, state: Action, details: Record<string, unknown> = {}) {
    this.db.prepare('INSERT INTO events (plan_id, at, state, details) VALUES (?, ?, ?, ?)')
      .run(id, new Date().toISOString(), state, JSON.stringify(details));
  }

  insert(plan: ChangePlan) {
    this.transaction(() => {
      this.db.prepare('INSERT INTO plans (id, document) VALUES (?, ?)').run(plan.change_id, JSON.stringify(plan));
      this.append(plan.change_id, 'proposed');
    });
  }

  review(id: string) {
    const row = this.db.prepare('SELECT document FROM plans WHERE id = ?').get(id);
    if (!row) throw new NetBoxError('Unknown change ID.');
    const plan = JSON.parse(String(row.document)) as ChangePlan;
    const events = this.db.prepare('SELECT at, state, details FROM events WHERE plan_id = ? ORDER BY sequence')
      .all(id).map((event): Event => ({
        at: String(event.at),
        state: event.state as Action,
        details: JSON.parse(String(event.details)) as Record<string, unknown>,
      }));
    const last = events.at(-1)?.state;
    if (!last) throw new Error('The audit record is missing its initial event.');
    const expired = ['proposed', 'approved'].includes(last) && Date.now() >= Date.parse(plan.expires_at);
    return { plan, state: expired ? 'expired' as const : last, events };
  }

  approve(id: string, operator: string) {
    this.transaction(() => {
      const { state } = this.review(id);
      if (state !== 'proposed') throw new NetBoxError(`Change is ${state} and cannot be approved.`);
      this.append(id, 'approved', { operator });
    });
  }

  claim(id: string, validateTarget: (plan: ChangePlan) => void): ChangePlan {
    return this.transaction(() => {
      const { plan, state } = this.review(id);
      if (state === 'proposed') throw new NetBoxError('Change requires operator approval in a terminal.');
      if (state !== 'approved') throw new NetBoxError(`Change is ${state} and cannot be applied.`);
      validateTarget(plan);
      this.append(id, 'applying');
      return plan;
    });
  }

  finish(id: string, outcome: MutationOutcome) {
    this.append(id, outcome.status, outcome);
  }
}
