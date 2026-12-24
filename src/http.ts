import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { hostHeaderValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { ChangeService } from './changes.js';
import type { HttpConfig } from './config.js';
import type { NetBoxClient } from './netbox.js';
import { createServer as createMcpServer } from './server.js';

const MAX_REQUEST_BYTES = 64 * 1024;

export async function serveHttp(config: HttpConfig, netbox: NetBoxClient, version: string, changes?: ChangeService) {
  const expected = Buffer.from(config.token);
  const validHost = hostHeaderValidation(config.allowedHosts);
  const logError = () => console.error('MCP HTTP transport error.');
  const mcp = createMcpHandler(() => createMcpServer(netbox, version, changes), {
    maxRequestBodySize: MAX_REQUEST_BYTES,
    onerror: logError,
  });
  const handle = toNodeHandler(mcp, { maxRequestBodySize: MAX_REQUEST_BYTES, onerror: logError });

  const http = createServer({ headersTimeout: 10000, requestTimeout: 15000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!validHost(req, res)) return;

    if (req.url === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    if (req.url !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.origin !== undefined) {
      res.writeHead(403).end();
      return;
    }

    const presented = req.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
    const actual = Buffer.from(presented ?? '');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer realm="netbox-mcp"' }).end();
      return;
    }
    void handle(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(config.port, config.host, () => {
      http.removeListener('error', reject);
      resolve();
    });
  });
  const address = http.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP listener.');

  const close = async () => {
    const closed = new Promise<void>((resolve, reject) => {
      http.close((error) => error ? reject(error) : resolve());
    });
    await Promise.all([closed, mcp.close()]);
  };
  return { port: address.port, close };
}
