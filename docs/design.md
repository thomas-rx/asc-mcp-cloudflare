# Design Note

## Why this shape

This repository exposes App Store Connect through a focused remote MCP server for Cloudflare Workers.

The Cloudflare MCP guidance currently recommends:

- remote MCP over Streamable HTTP,
- focused tools optimized for user goals,
- avoiding a thin wrapper around a full API schema.

That fits this project better than trying to mirror every `asc` command.

## Architecture

1. Cloudflare Worker receives MCP requests on `/mcp`.
2. A stateless `McpServer` is created per request via `createMcpHandler`.
3. The Worker signs short-lived Apple JWTs with `ES256` using Worker secrets.
4. The Worker calls the App Store Connect REST API directly.
5. Tool responses return compact, LLM-friendly JSON summaries.

## Why not reuse the Go CLI directly

The source project is a Go CLI. A Cloudflare Worker cannot realistically shell out to that binary, and turning the CLI into a reliable Worker-side WASM runtime would add a lot of complexity in exchange for poor ergonomics.

The chosen design keeps the command semantics where they matter:

- app lookup,
- exact build version filtering,
- review and release status visibility,
- TestFlight group visibility.

## Alternatives considered

### 1. Wrap the full REST schema as dozens or hundreds of MCP tools

Trade-off: broad coverage, but poor tool selection quality and more brittle prompts.

Rejected because Cloudflare explicitly recommends fewer, higher-signal tools for MCP servers.

### 2. Compile the Go client or CLI to WASM

Trade-off: more code reuse, but high runtime complexity and worse deployment/debugging ergonomics on Workers.

Rejected because direct REST calls from the Worker are simpler, more observable, and easier to maintain.

### 3. Keep only a single raw HTTP passthrough tool

Trade-off: maximum flexibility, but poor default UX for agents.

Rejected as the primary surface, but kept as `app_store_connect_request` as an escape hatch.

## Tool surface

- `validate_credentials`
- `find_apps`
- `list_builds`
- `list_testflight_groups`
- `list_app_store_versions`
- `list_review_submissions`
- `get_release_status`
- `app_store_connect_request`

## Invocation examples

### Find an app

```json
{
	"names": ["ASC Test 20260216074703"]
}
```

### Get recent builds for one marketing version

```json
{
	"appId": "6759231657",
	"marketingVersion": "1.0.0",
	"platforms": ["IOS"]
}
```

### Fetch a release-oriented snapshot

```json
{
	"appId": "6759231657",
	"platform": "IOS"
}
```

## Edge cases covered

- Worker secret missing or malformed
- escaped newline PEM secrets
- base64-encoded PEM secrets
- exact marketing-version build matching via `preReleaseVersions`
- App Store Connect pagination via `links.next`
- raw API fallback for unsupported endpoints
