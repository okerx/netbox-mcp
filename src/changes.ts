import { randomUUID } from 'node:crypto';
import { writeCatalog } from './catalog.js';
import { ChangeStore } from './change-store.js';
import type { ChangePlan } from './change-store.js';
import type { WriteConfig } from './config.js';
import { NetBoxError } from './netbox.js';
import type { NetBoxClient } from './netbox.js';

const PLAN_TTL_MS = 15 * 60 * 1000;
const MAX_CHANGE_BYTES = 16 * 1024;

export class ChangeService {
  private readonly store: ChangeStore;
  private readonly running = new Set<Promise<unknown>>();
  private closing = false;

  constructor(
    private readonly netbox: NetBoxClient,
    private readonly target: string,
    readonly config: WriteConfig,
  ) {
    this.store = new ChangeStore(config.auditDb);
  }

  async close() {
    this.closing = true;
    await Promise.allSettled(this.running);
    this.store.close();
  }

  private validateFields({ resource, operation, data }: Pick<ChangePlan, 'resource' | 'operation' | 'data'>) {
    if (!this.config.resources.includes(resource)) throw new NetBoxError(`Writes are disabled for ${resource}.`);
    const keys = Object.keys(data);
    if (!keys.length) throw new NetBoxError('Supply at least one field to change.');
    if (Buffer.byteLength(JSON.stringify(data)) > MAX_CHANGE_BYTES) throw new NetBoxError('The change exceeds 16 KiB.');
    const { fields, required } = writeCatalog[resource][operation];
    const unknown = keys.filter((name) => !fields.includes(name));
    if (unknown.length) throw new NetBoxError(`Fields outside the ${operation} schema: ${unknown.join(', ')}.`);
    const missing = required.filter((name) => !Object.hasOwn(data, name));
    if (missing.length) throw new NetBoxError(`Missing required fields: ${missing.join(', ')}.`);
    return keys;
  }

  async prepare(
    input: Pick<ChangePlan, 'resource' | 'operation' | 'reason' | 'data'> & { id?: number },
    signal: AbortSignal,
  ) {
    const { resource, operation, reason, data, id } = input;
    if (operation === 'update' ? id === undefined : id !== undefined) {
      throw new NetBoxError('Supply an object ID for updates. Omit the ID when creating a record.');
    }
    const keys = this.validateFields(input);

    let etag: string | null = null;
    let display: string | null = null;
    let currentValues: Record<string, unknown> | null = null;
    if (id !== undefined) {
      const params = new URLSearchParams({ fields: [...new Set(['id', 'display', ...keys])].join(',') });
      const snapshot = await this.netbox.detailWithEtag(resource, id, params, signal);
      const version = snapshot.apiVersion?.match(/^(\d+)\.(\d+)$/);
      const major = Number(version?.[1]);
      const minor = Number(version?.[2]);
      const timestamp = snapshot.etag?.match(/^W\/"([^"\r\n]+)"$/)?.[1];
      if (!(major > 4 || (major === 4 && minor >= 6)) || !timestamp || !Number.isFinite(Date.parse(timestamp))) {
        throw new NetBoxError('Updates require NetBox 4.6 or newer and its original API-Version and ETag headers.');
      }
      if (snapshot.object.id !== id) throw new NetBoxError('NetBox returned a different object than requested.');
      etag = snapshot.etag;
      display = typeof snapshot.object.display === 'string' ? snapshot.object.display : null;
      currentValues = Object.fromEntries(keys.filter((name) => Object.hasOwn(snapshot.object, name))
        .map((name) => [name, snapshot.object[name]]));
    }

    const change_id = randomUUID();
    const plan: ChangePlan = {
      change_id,
      target: this.target,
      resource,
      operation,
      object_id: id ?? null,
      display,
      etag,
      current_values: currentValues,
      data,
      reason,
      changelog_message: `MCP ${change_id} ${reason}`,
      expires_at: new Date(Date.now() + PLAN_TTL_MS).toISOString(),
    };
    if (this.closing || signal.aborted) throw new NetBoxError('Change preparation was cancelled.');
    this.store.insert(plan);
    return plan;
  }

  async apply(id: string, signal: AbortSignal) {
    if (this.closing || signal.aborted) throw new NetBoxError('Change application was cancelled before contacting NetBox.');
    const plan = this.store.claim(id, (candidate) => {
      if (candidate.target !== this.target) {
        throw new NetBoxError('The approved NetBox target differs from the current configuration.');
      }
      this.validateFields(candidate);
    });
    const operation = this.send(plan);
    this.running.add(operation);
    try {
      return await operation;
    } finally {
      this.running.delete(operation);
    }
  }

  private async send(plan: ChangePlan) {
    const outcome = await this.netbox.mutate(
      plan.resource,
      plan.object_id,
      { ...plan.data, changelog_message: plan.changelog_message },
      this.config.authorization,
      plan.etag,
    );
    try {
      this.store.finish(plan.change_id, outcome);
    } catch {
      throw new NetBoxError(`Could not record the result for ${plan.change_id}. Reconcile it in NetBox before proposing another change.`);
    }
    return { change_id: plan.change_id, ...outcome };
  }
}
