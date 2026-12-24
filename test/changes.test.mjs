import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ChangeStore } from '../dist/change-store.js';
import { readWriteConfig } from '../dist/config.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const readToken = 'nbt_example.read-only-fixture-token';
const writeToken = 'nbt_example.write-only-fixture-token';
const originalEtag = 'W/"2026-12-24T11:00:00Z"';

async function mockNetBox(t) {
  const writes = [];
  let etag = originalEtag;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      assert.equal(req.headers.authorization, `Bearer ${readToken}`);
      assert.equal(new URL(req.url, 'http://fixture').pathname, '/api/dcim/sites/7/');
      res.writeHead(200, { 'Content-Type': 'application/json', 'API-Version': '4.7', ETag: etag });
      res.end(JSON.stringify({ id: 7, display: 'East', description: 'Old' }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const requestId = `netbox-request-${writes.length + 1}`;
    writes.push({ path: req.url, method: req.method, headers: req.headers, data });
    const headers = { 'Content-Type': 'application/json', 'X-Request-ID': requestId };
    if (req.method === 'PATCH' && req.headers['if-match'] !== etag) {
      res.writeHead(412, headers).end('{}');
    } else if (data.name === 'Uncertain') {
      res.writeHead(503, headers).end('{}');
    } else {
      res.writeHead(req.method === 'POST' ? 201 : 200, headers).end(JSON.stringify({ id: 19 }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    writes,
    editSite: () => { etag = 'W/"2026-12-24T12:00:00Z"'; },
  };
}

function netboxTool(client, name, args) {
  return client.callTool({ name, arguments: args });
}

function payload(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  return result.structuredContent;
}

function toolError(result, pattern) {
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, pattern);
}

test('approved changes use a durable one-time plan and correlate writes to the NetBox changelog', { timeout: 15000 }, async (t) => {
  const netbox = await mockNetBox(t);
  const dir = await mkdtemp(join(tmpdir(), 'netbox-mcp-changes-'));
  const path = join(dir, 'audit.sqlite');
  const env = {
    NETBOX_URL: netbox.url, NETBOX_TOKEN: readToken, NETBOX_WRITE_TOKEN: writeToken,
    NETBOX_WRITE_RESOURCES: 'dcim/sites', NETBOX_AUDIT_DB: path,
  };
  const client = new Client({ name: 'changes-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli], env, stderr: 'inherit',
  }));
  const store = new ChangeStore(path, false);
  t.after(async () => {
    await client.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { tools } = await client.listTools();
  assert.equal(tools.length, 6);
  assert.equal(tools.find(({ name }) => name === 'netbox_apply_change').annotations.readOnlyHint, false);
  const catalog = payload(await netboxTool(client, 'netbox_resources', { resource: 'dcim/sites' }));
  assert.deepEqual(catalog.resources[0].write.create.required, ['name', 'slug']);
  const prepare = (args) => netboxTool(client, 'netbox_prepare_change', {
    operation: 'create', resource: 'dcim/sites', reason: 'NET-418 Add staging site', ...args,
  });
  const apply = (change_id) => netboxTool(client, 'netbox_apply_change', { change_id });
  toolError(await prepare({ data: { name: 'Missing slug' } }), /Missing required fields/);
  toolError(await prepare({ data: { name: 'East', slug: 'east', changelog_message: 'override' } }), /outside the create schema/);
  const plan = payload(await prepare({ data: { name: 'East', slug: 'east' } }));
  toolError(await apply(plan.change_id), /requires operator approval/);
  assert.equal(netbox.writes.length, 0);
  assert.equal(store.review(plan.change_id).state, 'proposed');

  const cliEnv = { ...process.env, NETBOX_AUDIT_DB: path };
  const piped = spawnSync(process.execPath, [cli, 'changes', 'approve', plan.change_id], {
    env: cliEnv, encoding: 'utf8', input: `approve ${plan.change_id}\n`,
  });
  assert.equal(piped.status, 1);
  assert.match(piped.stderr, /interactive operator terminal/);
  assert.equal(store.review(plan.change_id).state, 'proposed');
  store.approve(plan.change_id, 'operator-fixture');
  const results = await Promise.all([apply(plan.change_id), apply(plan.change_id)]);
  assert.equal(results.filter(({ isError }) => isError).length, 1);
  const success = payload(results.find(({ isError }) => !isError));
  assert.equal(success.object_id, 19);
  assert.equal(success.netbox_request_id, 'netbox-request-1');
  assert.equal(netbox.writes.length, 1);
  assert.equal(netbox.writes[0].method, 'POST');
  assert.equal(netbox.writes[0].headers.authorization, `Bearer ${writeToken}`);
  assert.equal(netbox.writes[0].data.changelog_message, `MCP ${plan.change_id} ${plan.reason}`);

  const reviewed = spawnSync(process.execPath, [cli, 'changes', 'review', plan.change_id], {
    env: cliEnv, encoding: 'utf8',
  });
  assert.equal(reviewed.status, 0, reviewed.stderr);
  const audit = JSON.parse(reviewed.stdout);
  assert.equal(audit.state, 'succeeded');
  assert.deepEqual(audit.events.map(({ state }) => state), ['proposed', 'approved', 'applying', 'succeeded']);
  assert.equal(audit.events[1].details.operator, 'operator-fixture');
  assert.equal(audit.events.at(-1).details.netbox_request_id, 'netbox-request-1');
  assert.ok(!reviewed.stdout.includes(readToken) && !reviewed.stdout.includes(writeToken));

  const update = payload(await prepare({ operation: 'update', id: 7, data: { description: 'New' } }));
  assert.deepEqual(update.current_values, { description: 'Old' });
  assert.equal(update.etag, originalEtag);
  store.approve(update.change_id, 'operator-fixture');
  netbox.editSite();
  toolError(await apply(update.change_id), /HTTP 412.*changed after preview/);
  assert.equal(store.review(update.change_id).state, 'rejected');
  assert.equal(netbox.writes[1].path, '/api/dcim/sites/7/');
  assert.equal(netbox.writes[1].headers['if-match'], originalEtag);

  const uncertain = payload(await prepare({ data: { name: 'Uncertain', slug: 'uncertain' } }));
  store.approve(uncertain.change_id, 'operator-fixture');
  toolError(await apply(uncertain.change_id), /uncertain outcome/);
  toolError(await apply(uncertain.change_id), /uncertain and cannot be applied/);
  assert.equal(store.review(uncertain.change_id).state, 'uncertain');
  assert.equal(netbox.writes.length, 3);
});

test('write configuration is opt-in and requires isolated credentials, a supported resource and a durable path', () => {
  const env = { NETBOX_WRITE_RESOURCES: 'dcim/sites', NETBOX_WRITE_TOKEN: writeToken };
  assert.equal(readWriteConfig({ NETBOX_WRITE_TOKEN: writeToken }), undefined);
  assert.throws(() => readWriteConfig({ ...env, NETBOX_TOKEN: writeToken }), /must be separate/);
  assert.throws(() => readWriteConfig({ ...env, NETBOX_WRITE_RESOURCES: 'users/tokens' }), /Unsupported writable resource/);
  assert.throws(() => readWriteConfig({ ...env, NETBOX_AUDIT_DB: ':memory:' }), /absolute SQLite file path/);
});
