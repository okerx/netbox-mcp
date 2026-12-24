import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { writeCatalog } from './catalog.js';

export type WriteResource = keyof typeof writeCatalog;

export type WriteConfig = {
  auditDb: string;
  authorization: string;
  resources: WriteResource[];
};

export type NetBoxConfig = {
  apiUrl: URL;
  authorization?: string;
  timeoutMs: number;
};

export type HttpConfig = {
  host: string;
  port: number;
  token: string;
  allowedHosts: string[];
};

function authorizationHeader(env: NodeJS.ProcessEnv, variable: string): string | undefined {
  const token = env[variable]?.trim();
  const auth = env.NETBOX_AUTH_SCHEME?.trim().toLowerCase() || 'auto';
  if (token && !/^[\x21-\x7e]+$/.test(token)) {
    throw new Error(`${variable} must contain only printable ASCII characters without spaces.`);
  }
  if (!['auto', 'bearer', 'token'].includes(auth)) {
    throw new Error('NETBOX_AUTH_SCHEME must be auto, bearer, or token.');
  }
  const scheme = auth === 'bearer' || (auth === 'auto' && token?.startsWith('nbt_'))
    ? 'Bearer'
    : 'Token';
  return token ? `${scheme} ${token}` : undefined;
}

export function readAuditPath(env: NodeJS.ProcessEnv): string {
  const path = env.NETBOX_AUDIT_DB?.trim();
  if (!path || !isAbsolute(path)) throw new Error('Set NETBOX_AUDIT_DB to an absolute SQLite file path.');
  return path;
}

export function readWriteConfig(env: NodeJS.ProcessEnv): WriteConfig | undefined {
  const names = env.NETBOX_WRITE_RESOURCES?.trim();
  if (!names) return undefined;
  const authorization = authorizationHeader(env, 'NETBOX_WRITE_TOKEN');
  if (!authorization) throw new Error('Set NETBOX_WRITE_TOKEN when enabling NetBox changes.');
  if ([env.NETBOX_TOKEN, env.MCP_HTTP_TOKEN].some((token) => token?.trim() === env.NETBOX_WRITE_TOKEN?.trim())) {
    throw new Error('NETBOX_WRITE_TOKEN must be separate from NETBOX_TOKEN and MCP_HTTP_TOKEN.');
  }
  const resources = [...new Set(names.split(',').map((name) => name.trim()))];
  for (const resource of resources) {
    if (!Object.hasOwn(writeCatalog, resource)) throw new Error(`Unsupported writable resource ${resource}.`);
  }
  return { auditDb: readAuditPath(env), authorization, resources: resources as WriteResource[] };
}

function integerEnv(
  env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function readNetBoxConfig(env: NodeJS.ProcessEnv): NetBoxConfig {
  let apiUrl: URL;
  try {
    apiUrl = new URL(env.NETBOX_URL ?? '');
  } catch {
    throw new Error('Set NETBOX_URL to the absolute URL of your NetBox installation.');
  }
  if (
    !['http:', 'https:'].includes(apiUrl.protocol) || apiUrl.username || apiUrl.password ||
    apiUrl.search || apiUrl.hash
  ) {
    throw new Error('NETBOX_URL must be an HTTP(S) URL without credentials, a query, or a fragment.');
  }
  const basePath = apiUrl.pathname.replace(/\/+$/, '');
  apiUrl.pathname = basePath.endsWith('/api') ? `${basePath}/` : `${basePath}/api/`;

  return {
    apiUrl,
    authorization: authorizationHeader(env, 'NETBOX_TOKEN'),
    timeoutMs: integerEnv(env, 'NETBOX_TIMEOUT_MS', 10000, 100, 60000),
  };
}

export function readHttpConfig(env: NodeJS.ProcessEnv): HttpConfig {
  const token = env.MCP_HTTP_TOKEN?.trim();
  if (!token || !/^[A-Za-z0-9._~+/-]{32,256}={0,2}$/.test(token)) {
    throw new Error('Set MCP_HTTP_TOKEN to a separate bearer secret of at least 32 characters.');
  }
  const host = env.MCP_HOST?.trim() || '127.0.0.1';
  if (host !== 'localhost' && !isIP(host)) {
    throw new Error('MCP_HOST must be localhost or an IP address.');
  }
  const allowedHosts = (env.MCP_ALLOWED_HOSTS ?? '').split(',')
    .map((item) => item.trim().toLowerCase()).filter(Boolean);
  for (const name of allowedHosts) {
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name) &&
        !(name.startsWith('[') && name.endsWith(']') && isIP(name.slice(1, -1)) === 6)) {
      throw new Error('MCP_ALLOWED_HOSTS must contain only hostnames or IPs without ports.');
    }
  }
  return {
    host,
    port: integerEnv(env, 'MCP_PORT', 3000, 1, 65535),
    token,
    allowedHosts: [...new Set(['localhost', '127.0.0.1', '[::1]', ...allowedHosts])],
  };
}
