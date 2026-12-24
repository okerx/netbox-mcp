#!/usr/bin/env node
import { createRequire } from 'node:module';
import { userInfo } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { readAuditPath, readHttpConfig, readNetBoxConfig, readWriteConfig } from './config.js';
import { serveHttp } from './http.js';
import { NetBoxClient } from './netbox.js';
import { changeId, createServer } from './server.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

async function reviewChange(action: string | undefined, id: string | undefined) {
  if ((action !== 'review' && action !== 'approve') || !changeId.safeParse(id).success || id === undefined) {
    throw new Error('Usage: netbox-mcp changes <review|approve> <change-id>');
  }
  if (action === 'approve' && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error('Change approval requires an interactive operator terminal.');
  }

  const { ChangeStore } = await import('./change-store.js');
  const store = new ChangeStore(readAuditPath(process.env), false);
  try {
    const review = store.review(id);
    const preview = JSON.stringify(review, null, 2).replace(
      /[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    console.log(preview);
    if (action === 'review') return;
    if (review.state !== 'proposed') throw new Error(`Change is ${review.state} and cannot be approved.`);

    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const challenge = `approve ${id}`;
      const answer = await prompt.question(`Type ${challenge} to approve this exact plan: `);
      if (answer !== challenge) throw new Error('Approval cancelled.');
      store.approve(id, userInfo().username);
      console.log(`Change ${id} approved for a single application.`);
    } finally {
      prompt.close();
    }
  } finally {
    store.close();
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    transport: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
  } });
  if (values.help) {
    console.log(`Usage: netbox-mcp [--transport stdio|http]
       netbox-mcp changes <review|approve> <change-id>

Set NETBOX_URL and, for authenticated NetBox instances, NETBOX_TOKEN.
HTTP also requires MCP_HTTP_TOKEN and defaults to 127.0.0.1:3000.`);
    return;
  }
  if (values.version) {
    console.log(version);
    return;
  }
  if (positionals.length) {
    const [command, action, id] = positionals;
    if (command !== 'changes' || positionals.length !== 3 || values.transport !== undefined) {
      throw new Error('Invalid command. Run netbox-mcp --help for usage.');
    }
    await reviewChange(action, id);
    return;
  }

  const transport = values.transport ?? process.env.MCP_TRANSPORT ?? 'stdio';
  if (transport !== 'stdio' && transport !== 'http') {
    throw new Error('Transport must be stdio or http.');
  }
  const netboxConfig = readNetBoxConfig(process.env);
  const netbox = new NetBoxClient(netboxConfig);
  const http = transport === 'http' ? readHttpConfig(process.env) : undefined;
  if (http && http.token === process.env.NETBOX_TOKEN?.trim()) {
    throw new Error('MCP_HTTP_TOKEN and NETBOX_TOKEN must be different credentials.');
  }
  const write = readWriteConfig(process.env);
  const changes = write ? new (await import('./changes.js')).ChangeService(netbox, netboxConfig.apiUrl.href, write) : undefined;
  let close: () => Promise<void>;

  try {
    if (http) {
      const listener = await serveHttp(http, netbox, version, changes);
      close = listener.close;
      console.error(`NetBox MCP listening on ${http.host} port ${listener.port}.`);
    } else {
      const stdio = serveStdio(() => createServer(netbox, version, changes), {
        onerror: () => console.error('MCP stdio transport error.'),
      });
      close = () => stdio.close();
    }
  } catch (error) {
    await changes?.close();
    throw error;
  }

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), (changes ? netboxConfig.timeoutMs : 0) + 5000);
    deadline.unref();
    void close().finally(() => changes?.close()).then(() => process.exit(0), () => process.exit(1));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'NetBox MCP failed to start.');
  process.exitCode = 1;
});
