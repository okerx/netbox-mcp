import { z } from 'zod';
import type { NetBoxConfig } from './config.js';

const MAX_RESPONSE_BYTES = 1024 * 1024;
export const netboxObject = z.record(z.string(), z.unknown());
const objectList = z.array(netboxObject);
const paginated = z.object({
  count: z.int().nonnegative(),
  next: z.string().nullable(),
  results: objectList,
});

export class NetBoxError extends Error {}

export type MutationOutcome = {
  status: 'succeeded' | 'rejected' | 'uncertain';
  http_status: number | null;
  object_id: number | null;
  netbox_request_id: string | null;
};

function statusMessage(status: number): string {
  switch (status) {
    case 400: return 'NetBox rejected the query (400). Check the filters and their values.';
    case 401: return 'NetBox refused authentication (401). Check NETBOX_TOKEN and its scheme.';
    case 403: return 'NetBox denied access (403). Check the token and its view permissions.';
    case 404: return 'NetBox returned 404. Check the object ID, API base URL, permissions, and installed version.';
    case 429: return 'NetBox rate limited the request (429). Try again later.';
    default: return `NetBox returned HTTP ${status}.`;
  }
}

async function readJson(response: Response): Promise<unknown> {
  const tooLarge = () => new NetBoxError('NetBox response exceeded 1 MiB. Request fewer results or select fields.');
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) throw new NetBoxError('NetBox returned an empty response.');

  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new NetBoxError('NetBox did not return valid JSON. Check the API URL and reverse proxy.');
  }
}

export class NetBoxClient {
  constructor(private readonly config: NetBoxConfig) {}

  private async get(path: string, params: URLSearchParams, signal: AbortSignal) {
    const url = new URL(path, this.config.apiUrl);
    url.search = params.toString();
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const headers = new Headers({ accept: 'application/json' });
    if (this.config.authorization) headers.set('authorization', this.config.authorization);

    try {
      const response = await fetch(url, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.any([signal, timeout]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 300 && response.status < 400) {
          throw new NetBoxError('NetBox redirected the request. Set NETBOX_URL to the final API host and base path.');
        }
        throw new NetBoxError(statusMessage(response.status));
      }
      return {
        data: await readJson(response),
        etag: response.headers.get('etag'),
        apiVersion: response.headers.get('api-version'),
      };
    } catch (error) {
      if (error instanceof NetBoxError) throw error;
      if (signal.aborted) throw new NetBoxError('NetBox request was cancelled.');
      if (timeout.aborted) throw new NetBoxError('NetBox request timed out.');
      throw new NetBoxError('Could not reach NetBox. Check NETBOX_URL, network connectivity, and TLS.');
    }
  }

  async list(resource: string, params: URLSearchParams, offset: number, signal: AbortSignal) {
    const { data } = await this.get(`${resource}/`, params, signal);
    const result = paginated.safeParse(data);
    if (!result.success) throw new NetBoxError('NetBox returned an invalid paginated response.');

    const { count, next, results } = result.data;
    let nextOffset: number | null = null;
    if (next !== null) {
      try {
        // Keep only the offset. The upstream URL is never followed or returned.
        const raw = new URL(next, this.config.apiUrl).searchParams.get('offset');
        if (!raw || !/^\d+$/.test(raw)) throw new Error();
        nextOffset = Number(raw);
        if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) throw new Error();
      } catch {
        throw new NetBoxError('NetBox returned an invalid next-page offset.');
      }
    }
    return { count, offset, next_offset: nextOffset, results };
  }

  async detail(resource: string, id: number, params: URLSearchParams, signal: AbortSignal) {
    return (await this.detailWithEtag(resource, id, params, signal)).object;
  }

  async detailWithEtag(resource: string, id: number, params: URLSearchParams, signal: AbortSignal) {
    const { data, etag, apiVersion } = await this.get(`${resource}/${id}/`, params, signal);
    const result = netboxObject.safeParse(data);
    if (!result.success) throw new NetBoxError('NetBox returned an invalid object response.');
    return { object: result.data, etag, apiVersion };
  }

  async available(path: string, limit: number, signal: AbortSignal) {
    const params = new URLSearchParams({ limit: String(limit) });
    const { data } = await this.get(path, params, signal);
    const result = objectList.safeParse(data);
    if (!result.success) throw new NetBoxError('NetBox returned an invalid availability response.');
    return result.data.slice(0, limit);
  }

  async mutate(
    resource: string, id: number | null, data: Record<string, unknown>, authorization: string, etag: string | null,
  ): Promise<MutationOutcome> {
    const path = id === null ? `${resource}/` : `${resource}/${id}/`;
    const headers = new Headers({ accept: 'application/json', 'content-type': 'application/json', authorization });
    if (etag !== null) headers.set('if-match', etag);
    let response: Response;
    try {
      response = await fetch(new URL(path, this.config.apiUrl), {
        method: id === null ? 'POST' : 'PATCH',
        headers,
        body: JSON.stringify(data),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch {
      return { status: 'uncertain', http_status: null, object_id: id, netbox_request_id: null };
    }

    const requestId = response.headers.get('x-request-id');
    const outcome: MutationOutcome = {
      status: 'uncertain',
      http_status: response.status,
      object_id: id,
      netbox_request_id: requestId && /^[a-zA-Z0-9._-]{1,128}$/.test(requestId) ? requestId : null,
    };
    if (response.status === (id === null ? 201 : 200)) {
      outcome.status = 'succeeded';
      if (id === null) {
        try {
          const created = z.object({ id: z.int().positive() }).safeParse(await readJson(response));
          if (created.success) outcome.object_id = created.data.id;
        } catch {
          // The 201 confirms creation even if the body stops before the new ID arrives.
        }
        return outcome;
      }
    } else if ([400, 401, 403, 404, 405, 409, 412, 415, 422, 429].includes(response.status)) {
      outcome.status = 'rejected';
    }

    await response.body?.cancel().catch(() => undefined);
    return outcome;
  }
}
