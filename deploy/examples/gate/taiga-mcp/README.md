# Taiga as an MCP server

An example of a product-specific backend that lives outside the Gate. It writes to
[Taiga](https://taiga.io) in the name of the calling user and replaces the Gate tool type
`taigaApi`, which 0.50 removed. Copy it and make it yours: it is an example, not a supported
ATF service.

| File | Content |
| --- | --- |
| [`server.ts`](server.ts) | The MCP server. One file, no dependencies. |
| [`gate-tools.yaml`](gate-tools.yaml) | The three Gate tools that call it |
| [`server.test.ts`](server.test.ts) | Tests against a simulated Taiga: `bun test ./deploy/examples/gate/taiga-mcp/` |

## How a call travels

1. The Gate checks scopes, policy and approval, as for every tool.
2. The Gate exchanges the caller's token at the identity provider (RFC 8693) for an access token
   Taiga accepts. An `http` tool cannot do this: the Gate never binds the caller's token into a request.
3. This server hands that token to `POST /api/v1/auth` and gets a Taiga session of the same user,
   so Taiga applies that user's own permissions. There is no service credential.
4. Updates read the current `version` first and send it along. If somebody else was faster, the
   answer is `TAIGA_VERSION_CONFLICT` and nothing is overwritten.

Only a fixed list of fields comes back, and errors are stable codes (`TAIGA_FORBIDDEN`,
`TAIGA_NOT_FOUND`, …), the same as `taigaApi` returned.

## Run it

```bash
TAIGA_URL=https://taiga.example.com bun run deploy/examples/gate/taiga-mcp/server.ts
```

`PORT` defaults to 3010, `HOST` to `0.0.0.0`. The endpoint is `/mcp`, the health check `/healthz`.

- **Put TLS in front of it**, or keep it on a private network. It receives users' access tokens.
- **Taiga** needs its OpenID login plugin, the one that accepts `{"type": "openid", "access_token": …}`.
- **The identity provider** must allow the Gate's client to exchange tokens for the `audience` in
  `gate-tools.yaml`, and the exchanged token must lead Taiga to the same account as a normal login.
  Compare the `sub` of both before you switch: a different one can create a second Taiga user.

## Connect the Gate

Merge [`gate-tools.yaml`](gate-tools.yaml) into the Gate's configuration and set
`TAIGA_MCP_CLIENT_SECRET`. With `server.outbound.allowedHosts`, list this server and the identity
provider; Taiga no longer needs to be listed. The Gate refuses loopback addresses. If this server has
a private address, set `server.allowPrivateAddress: true`. That does not cover the token endpoint of
the identity provider, which must resolve to a public address.

Coming from `taigaApi`, keep your tool names, scopes, schemas and approval rules, and replace
`operation` with `targetTool` of the same name. `apiBaseUrl` becomes `TAIGA_URL`.
