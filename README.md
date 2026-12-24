# NetBox MCP

Query NetBox inventory and IP address management from MCP agents. The server defaults to read-only access and supports optional, operator-approved changes. It uses the official TypeScript MCP SDK and runs over stdio or Streamable HTTP. Its catalog covers 49 NetBox collections, including sites, devices, interfaces, cables, circuits, prefixes, IP addresses, VLANs, VRFs, tenants, and virtual machines. The catalog was generated from the [NetBox 4.7.8 demo schema](https://demo.netbox.dev/api/schema/).

## Run locally

Use Node.js 22.12 or newer. Create a NetBox token for a service account with view permissions on the models and objects you want agents to access. Prefer a v2 token with write access disabled. [NetBox REST API authentication](https://netbox.readthedocs.io/en/stable/integrations/rest-api/#authentication)

```sh
npm ci
npm run build
cp .env.example .env
chmod 600 .env
```

Set `NETBOX_URL` and `NETBOX_TOKEN` in `.env`. Configure your MCP client to launch the following command using absolute paths for both files.

```sh
node --env-file=/path/to/netbox-mcp/.env /path/to/netbox-mcp/dist/cli.js --transport stdio
```

To distribute the CLI from a source checkout, build a tarball with `npm pack` and install the generated `.tgz` with `npm install -g /path/to/package.tgz`. This installs the `netbox-mcp` command.

## Run over HTTP

Generate a separate MCP secret with `openssl rand -hex 32` and set `MCP_HTTP_TOKEN` in `.env`. These commands start the container on localhost port 3000 and check its health.

```sh
docker compose up --build -d
curl -fsS http://127.0.0.1:3000/healthz
```

Clients connect to `http://127.0.0.1:3000/mcp` and send `Authorization: Bearer <MCP_HTTP_TOKEN>` on every MCP request. `/healthz` reports process liveness. Use `netbox_list` to confirm that the service account can read NetBox.

For hosted deployments, put `/mcp` behind an HTTPS reverse proxy and set `MCP_ALLOWED_HOSTS` to include the proxy's MCP hostname, for example `mcp.example.com`. Preserve or set an allowed `Host`, pass through the authorization header, and keep the container port private. The HTTP transport is stateless. Authenticated callers share the configured NetBox service credentials. Use separate instances and credentials for different access scopes. Clients that require OAuth discovery need an OAuth-capable gateway that authenticates callers before forwarding to this service. [MCP HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) · [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)

You can also run HTTP directly with `node --env-file=.env dist/cli.js --transport http`. For a containerized stdio server, build the image with `docker build -t netbox-mcp .` and configure the client to launch `docker run --rm -i --env-file /path/to/.env netbox-mcp --transport stdio`.

## Docker Hub releases

Publishing a GitHub release runs the [Docker release workflow](.github/workflows/docker-release.yml). It smoke-tests the container and publishes one image for `linux/amd64` and `linux/arm64` under the exact Git tag, such as `v0.1.0`. Prereleases receive their release tag. The stable release GitHub marks as **Latest** also receives the `latest` tag. [Publishing Docker images with GitHub Actions](https://docs.github.com/en/actions/tutorials/publish-packages/publish-docker-images)

To configure publishing, create the Docker Hub repository and set these entries in the GitHub repository under **Settings → Secrets and variables → Actions**.

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `DOCKERHUB_USERNAME` | Docker Hub account used to authenticate. |
| Secret | `DOCKERHUB_TOKEN` | Docker Hub access token with permission to push to the repository. |
| Variable | `DOCKERHUB_IMAGE` | Optional `namespace/repository` override, useful for an organization repository. Defaults to `<DOCKERHUB_USERNAME>/netbox-mcp`. |

After the workflow publishes a release, replace the namespace and tag below with yours. Use the same `.env` as for local Docker deployment. The named volume preserves the SQLite audit log when writes are enabled.

```sh
image=your-dockerhub-namespace/netbox-mcp:v0.1.0
docker pull "$image"
docker run --rm --env-file .env \
  --publish 127.0.0.1:3000:3000 \
  --env NETBOX_AUDIT_DB=/var/lib/netbox-mcp/changes.sqlite \
  --volume netbox-mcp-audit:/var/lib/netbox-mcp \
  "$image"
```

## Connect an agent

### Codex

Use the following entry in `~/.codex/config.toml` for local stdio.

```toml
[mcp_servers.netbox]
command = "/absolute/path/to/node"
args = ["--env-file=/path/to/netbox-mcp/.env", "/path/to/netbox-mcp/dist/cli.js", "--transport", "stdio"]
```

For Streamable HTTP, export `MCP_HTTP_TOKEN` in the environment that launches Codex. Register the URL with `codex mcp add`.

```sh
codex mcp add netbox --url https://mcp.example.com/mcp --bearer-token-env-var MCP_HTTP_TOKEN
```

[Codex MCP configuration](https://developers.openai.com/codex/mcp)

### Claude Desktop and Claude Code

Use this entry in Claude Desktop's `claude_desktop_config.json` or Claude Code's `.mcp.json`. Use the absolute Node executable path for desktop clients whose environment has a limited `PATH`.

```json
{
  "mcpServers": {
    "netbox": {
      "command": "/absolute/path/to/node",
      "args": ["--env-file=/path/to/netbox-mcp/.env", "/path/to/netbox-mcp/dist/cli.js", "--transport", "stdio"]
    }
  }
}
```

For remote Claude Code, set `MCP_HTTP_TOKEN` in its process environment and use the following as the `netbox` entry.

```json
{
  "type": "http",
  "url": "https://mcp.example.com/mcp",
  "headers": { "Authorization": "Bearer ${MCP_HTTP_TOKEN}" }
}
```

[Claude Code MCP configuration](https://code.claude.com/docs/en/mcp)

### VS Code and OpenAI Responses API

In VS Code, use **MCP: Add Server** and select **Command** with the stdio command above, or **HTTP** with your `/mcp` URL. For HTTP, use `Authorization: Bearer ${MCP_HTTP_TOKEN}` in the portable MCP configuration and provide the environment variable to the runtime. [VS Code MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)

In the OpenAI Responses API, use an `mcp` tool with your `server_url` ending in `/mcp` and pass the server's `MCP_HTTP_TOKEN` as `authorization` on each request. [Remote MCP in the Responses API](https://developers.openai.com/api/docs/guides/tools-connectors-mcp)

## Tools

| Tool | Purpose |
| --- | --- |
| `netbox_resources` | List resource names or discover filters for one resource. Set `include_lookups` to see lookup suffixes. |
| `netbox_list` | Search and filter a collection. Returns `count`, `results`, and `next_offset`. |
| `netbox_get` | Read a record by resource and numeric ID. |
| `netbox_available_ipam` | Sample unused addresses in a prefix or range, or inspect available child CIDR blocks in a prefix. |

This `netbox_list` query finds active devices at the `london` site.

```json
{
  "resource": "dcim/devices",
  "filters": { "site": "london", "status": "active" },
  "fields": ["id", "name", "status", "primary_ip"],
  "limit": 10
}
```

Repeat the same query with `offset` set to the returned `next_offset` until it is `null`. Use `q` for NetBox search, arrays for repeated query parameters, and `cf_<name>` for custom fields supported by your instance. Use `fields` for selected fields or `brief: true` for NetBox's brief representation. IPAM availability uses `kind: "prefix_ips"`, `"prefix_children"`, or `"range_ips"` with the parent record's `id`. Allocation state can change after the call. [NetBox filtering](https://netbox.readthedocs.io/en/stable/reference/filtering/) · [NetBox REST API](https://netbox.readthedocs.io/en/stable/integrations/rest-api/)

## Audited changes

Enable single-record creates and updates by listing the resources agents may propose in `NETBOX_WRITE_RESOURCES`, for example `dcim/sites,ipam/prefixes`. Give `NETBOX_WRITE_TOKEN` its own NetBox service account with add and change permissions limited to those resources. Keep `NETBOX_TOKEN` scoped to views. Writes use SQLite and require Node.js 22.13 or newer. The Compose image includes Node.js 24 and stores the database on its `audit` volume. For a local process, set `NETBOX_AUDIT_DB` to an absolute file path in an existing, private directory. [NetBox token permissions](https://netbox.readthedocs.io/en/stable/integrations/rest-api/#restricting-write-operations) · [Node.js SQLite](https://nodejs.org/api/sqlite.html)

1. The agent calls `netbox_prepare_change` with `operation`, `resource`, `data`, and a `reason`. Updates also take `id`. The preview shows the target, proposed data, changelog message, and current values returned by NetBox for the selected fields. Use `netbox_resources` to discover writable fields for a resource.
2. The operator runs the approval command in an interactive terminal. Review the plan and type the exact `approve <change-id>` phrase shown in the prompt. Approval expires 15 minutes after preparation.
3. Tell the agent the plan was approved. The agent calls `netbox_apply_change` with only the `change_id`. The server records an attempt before sending the write. Each plan can be attempted once.

```sh
docker compose exec netbox-mcp node dist/cli.js changes approve <change-id>
docker compose exec netbox-mcp node dist/cli.js changes review <change-id>
```

For a local installation, use `node --env-file=.env dist/cli.js changes approve <change-id>` and the corresponding `changes review` command. The approval command is available to operators with access to the audit database. Keep that database, direct NetBox write credentials, and the approval terminal outside the agent's shell access. For hosted writes, run the service and audit volume on one host. The audit database contains proposed values and should have the same access controls and backup policy as the inventory it describes.

Updates require NetBox 4.6 or newer. Preserve NetBox's `API-Version` and `ETag` response headers and `If-Match` request header through proxies. If the record changed after preview, NetBox rejects the update and the agent can prepare a fresh plan. [NetBox concurrent update protection](https://netbox.readthedocs.io/en/stable/integrations/rest-api/#concurrent-update-protection)

`changes review` shows the plan, timestamps, approving OS account, attempt state, and NetBox request ID when available. The ID in the plan also appears in NetBox's native changelog message. An `uncertain` outcome or an `applying` state left by an interrupted process may represent a committed write. Check NetBox's record and changelog before proposing another change. [NetBox change logging](https://netbox.readthedocs.io/en/stable/features/change-logging/)

## Configuration

| Variable | Meaning |
| --- | --- |
| `NETBOX_URL` | Required NetBox installation URL. A subpath or trailing `/api/` is accepted. |
| `NETBOX_TOKEN` | API token. Leave empty only if view permissions are exempt for the required endpoints. |
| `NETBOX_AUTH_SCHEME` | `auto` by default. Uses `Bearer` for `nbt_` tokens and `Token` for legacy tokens. Overrides are `bearer` and `token`. |
| `NETBOX_TIMEOUT_MS` | Upstream timeout, default `10000`. |
| `NETBOX_WRITE_RESOURCES` | Comma-separated write allowlist. An empty value runs read-only. |
| `NETBOX_WRITE_TOKEN` | Separate API token for approved writes. Uses `NETBOX_AUTH_SCHEME`. |
| `NETBOX_AUDIT_DB` | Absolute SQLite file path for local writes and approvals. Compose sets its volume path. |
| `MCP_TRANSPORT` | `stdio` by default. The `--transport` flag takes precedence. |
| `MCP_HTTP_TOKEN` | Required in HTTP mode. Use a random secret separate from `NETBOX_TOKEN`. |
| `MCP_HOST` | HTTP bind address. Defaults to `127.0.0.1` locally and `0.0.0.0` in the container. |
| `MCP_PORT` | HTTP listener port, default `3000`. For the Compose host port, set `MCP_PUBLISH_PORT`. |
| `MCP_ALLOWED_HOSTS` | Additional accepted hostnames or IPs, comma-separated and without ports. Loopback hosts are allowed by default. |

Use `NODE_EXTRA_CA_CERTS` for a NetBox deployment with a private CA. Only the server process needs the NetBox tokens. Requests use fixed, allowlisted routes, ignore upstream redirects, cap responses at 1 MiB, and verify TLS through Node. The HTTP endpoint accepts server-side agents and rejects requests carrying a browser `Origin` header. NetBox credentials and upstream error bodies are excluded from tool errors.

The catalog is based on the NetBox 4.7 schema. Older installations can have different filters, fields, and endpoints. Discover the server's known filters with `netbox_resources`, and check your installation's `/api/schema/` for version-specific differences.

## Development

```sh
npm ci
npm test
```

Tests exercise stdio, Streamable HTTP, authorization, filtering, pagination, response bounds, and the audited change lifecycle against a local NetBox fixture. The catalog generator takes a NetBox OpenAPI JSON document.

```sh
curl -fsS -H 'Accept: application/json' https://demo.netbox.dev/api/schema/ -o /tmp/netbox-openapi.json
npm run generate:catalog -- /tmp/netbox-openapi.json
```

The resource allowlist lives in `scripts/generate-catalog.mjs`. Review the generated catalog before committing an update.

Apache-2.0 licensed. See [LICENSE](LICENSE).
