import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { readHttpConfig, readNetBoxConfig } from '../dist/config.js';
import { serveHttp } from '../dist/http.js';
import { NetBoxClient } from '../dist/netbox.js';

const netboxToken = 'nbt_example.read-only-fixture-token';
const httpToken = 'a-separate-fixture-token-at-least-32-characters';
const clientInfo = { name: 'netbox-test', version: '1.0.0' };
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

async function mockNetBox(t) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    const { pathname: path, searchParams } = url;
    requests.push({ path, searchParams, method: req.method, authorization: req.headers.authorization });
    const json = (body, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    };

    if (path === '/netbox/api/dcim/devices/') {
      const offset = Number(searchParams.get('offset'));
      if (searchParams.get('q') === 'oversized') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"results":["');
        res.end('x'.repeat(1024 * 1024));
        return;
      }
      if (searchParams.get('q') === 'redirect') {
        res.writeHead(302, { Location: '/private' }).end();
        return;
      }
      if (searchParams.get('q') === 'denied') {
        json({ detail: netboxToken }, 403);
        return;
      }
      json({
        count: 2,
        previous: null,
        next: offset ? null : 'https://another-host.invalid/api/dcim/devices/?limit=1&offset=1',
        results: [offset ? { id: 8, name: 'switch-2' } : { id: 7, name: 'switch-1' }],
      });
    } else if (path === '/netbox/api/dcim/devices/7/') {
      json({ id: 7, name: 'switch-1' });
    } else if (path === '/netbox/api/ipam/prefixes/11/available-ips/') {
      json([{ address: '192.0.2.2/24' }, { address: '192.0.2.3/24' }]);
    } else {
      json({ detail: 'Not found.' }, 404);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}/netbox/`, requests };
}

function call(client, name, args) {
  return client.callTool({ name, arguments: args });
}

function payload(reply) {
  assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
  return reply.structuredContent;
}

test('stdio discovers tools and queries NetBox with pagination, projection and repeated filters', { timeout: 10000 }, async (t) => {
  const { url, requests } = await mockNetBox(t);
  const client = new Client(clientInfo);
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [cli, '--transport', 'stdio'],
    env: { NETBOX_URL: url, NETBOX_TOKEN: netboxToken },
    stderr: 'inherit',
  }));

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'netbox_available_ipam', 'netbox_get', 'netbox_list', 'netbox_resources',
  ]);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint && tool.outputSchema));
  const discovery = payload(await call(client, 'netbox_resources', { resource: 'dcim/devices' }));
  assert.ok(discovery.resources[0].filters.includes('site'));
  assert.equal(requests.length, 0);

  const args = {
    resource: 'dcim/devices', filters: { site: ['east', 'west'], q: 'a+b & c', cf_tier: 'access' },
    fields: ['id', 'name'], limit: 1,
  };
  const first = await call(client, 'netbox_list', args);
  assert.deepEqual(payload(first), {
    resource: 'dcim/devices', count: 2, offset: 0, next_offset: 1,
    results: [{ id: 7, name: 'switch-1' }],
  });
  assert.deepEqual(JSON.parse(first.content[0].text), first.structuredContent);
  const second = payload(await call(client, 'netbox_list', { ...args, offset: first.structuredContent.next_offset }));
  assert.equal(second.results[0].id, 8);
  assert.equal(second.next_offset, null);
  const got = payload(await call(client, 'netbox_get', { resource: 'dcim/devices', id: 7, brief: true }));
  assert.equal(got.result.name, 'switch-1');
  const free = payload(await call(client, 'netbox_available_ipam', { kind: 'prefix_ips', id: 11, limit: 1 }));
  assert.deepEqual(free.results, [{ address: '192.0.2.2/24' }]);
  assert.equal(requests.length, 4);
  assert.ok(requests.every((req) => req.method === 'GET' && req.authorization === `Bearer ${netboxToken}`));
  assert.deepEqual(requests[0].searchParams.getAll('site'), ['east', 'west']);
  assert.equal(requests[0].searchParams.get('q'), 'a+b & c');
  assert.equal(requests[0].searchParams.get('fields'), 'id,name');
  assert.equal(requests[1].searchParams.get('offset'), '1');
  assert.equal(requests[2].searchParams.get('brief'), 'true');
  assert.equal(requests[3].searchParams.get('limit'), '1');

  const unknown = await call(client, 'netbox_list', { resource: 'dcim/devices', filters: { limit: 0 } });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown filter/);
  assert.equal(requests.length, 4);

  for (const [q, message] of [['denied', /403/], ['redirect', /redirected/], ['oversized', /1 MiB/]]) {
    const failure = await call(client, 'netbox_list', { resource: 'dcim/devices', filters: { q } });
    assert.equal(failure.isError, true);
    assert.match(failure.content[0].text, message);
    assert.ok(!JSON.stringify(failure).includes(netboxToken));
  }
  assert.ok(!requests.some(({ path }) => path === '/private'));
});

test('Streamable HTTP authenticates callers and supports legacy and modern MCP clients', { timeout: 10000 }, async (t) => {
  const { url, requests } = await mockNetBox(t);
  const backend = new NetBoxClient(readNetBoxConfig({ NETBOX_URL: `${url}api`, NETBOX_TOKEN: 'legacy-token' }));
  const listener = await serveHttp({ ...readHttpConfig({ MCP_HTTP_TOKEN: httpToken }), port: 0 }, backend, '0.1.0');
  t.after(listener.close);
  const base = `http://127.0.0.1:${listener.port}`;
  const mcp = new URL('/mcp', base);
  const Authorization = `Bearer ${httpToken}`;

  const health = await fetch(`${base}/healthz`);
  assert.deepEqual(await health.json(), { status: 'ok' });
  assert.equal((await fetch(mcp, { method: 'POST' })).status, 401);
  assert.equal((await fetch(mcp, { method: 'POST', headers: { Authorization: `Bearer ${netboxToken}` } })).status, 401);
  assert.equal((await fetch(mcp, { method: 'POST', headers: { Authorization, Origin: 'https://other.invalid' } })).status, 403);
  const unexpectedHost = request(mcp, { method: 'POST', headers: { Authorization, Host: 'other.invalid' } });
  unexpectedHost.end();
  const [hostResponse] = await once(unexpectedHost, 'response');
  hostResponse.resume();
  assert.equal(hostResponse.statusCode, 403);
  const huge = await fetch(mcp, {
    method: 'POST', headers: { Authorization, 'Content-Type': 'application/json' }, body: JSON.stringify('x'.repeat(65537)),
  });
  assert.equal(huge.status, 413);
  assert.equal(requests.length, 0);

  for (const mode of ['legacy', 'auto']) {
    const client = new Client(clientInfo, { versionNegotiation: { mode } });
    try {
      await client.connect(new StreamableHTTPClientTransport(mcp, { requestInit: { headers: { Authorization } } }));
      assert.equal(client.getProtocolEra(), mode === 'legacy' ? 'legacy' : 'modern');
      assert.equal((await client.listTools()).tools.length, 4);
      const result = payload(await call(client, 'netbox_get', { resource: 'dcim/devices', id: 7 }));
      assert.equal(result.result.name, 'switch-1');
    } finally {
      await client.close();
    }
  }
  assert.equal(requests.length, 2);
  assert.ok(requests.every((req) => req.authorization === 'Token legacy-token'));
});

test('configuration rejects malformed URLs and unauthenticated HTTP startup', () => {
  assert.throws(() => readNetBoxConfig({ NETBOX_URL: 'https://user:secret@netbox.example.com' }), /without credentials/);
  assert.throws(() => readNetBoxConfig({ NETBOX_URL: 'file:///path' }), /HTTP\(S\)/);
  assert.throws(() => readHttpConfig({}), /MCP_HTTP_TOKEN/);
  assert.throws(() => readHttpConfig({ MCP_HTTP_TOKEN: httpToken, MCP_ALLOWED_HOSTS: '*' }), /hostnames/);
  assert.throws(() => readHttpConfig({ MCP_HTTP_TOKEN: httpToken, MCP_PORT: 'bad' }), /MCP_PORT/);
});
