# ATF Extract Outpost

`@atf/outpost` mirrors local folders, S3, Google Drive, Dropbox and SharePoint Online / OneDrive for Business into ATF Extract. It runs as a non-root Docker container or as the sidecar of the desktop application.

## Docker

```sh
docker run --rm \
  -v "$PWD/outpost.yaml:/config/outpost.yaml:ro" \
  -v outpost-data:/data \
  -v "$PWD/source:/sources/source:ro" \
  ghcr.io/abillify/atf-outpost:outpost-v<version> daemon
```

The image is published by `.github/workflows/outpost-release.yml` only when an `outpost-v*` tag is pushed (tagged with that tag name, and `latest`); a product release (`vX.Y.Z`) does not publish it. Check the repository's tags for the newest `outpost-v*` before you pin a version — if none exists yet, build the image yourself from the repository root: `docker build -f apps/outpost/Dockerfile -t atf-outpost .`, then use `atf-outpost` instead of the GHCR name.

The image stores sync state and file credentials below `/data`. The default health endpoint is `127.0.0.1:8787`; set `OUTPOST_HEALTH_BIND` only when an unauthenticated network health endpoint is intentional. A non-loopback bind is logged as a warning.

Useful commands:

```sh
docker exec -it outpost atf-outpost once
docker exec -it outpost atf-outpost source-login <sourceId>
docker exec -it outpost atf-outpost confirm-deletes <sourceId>
```

Exit codes are `0` for success, `1` for item/source failures or missing source authorization, `2` for Extract connection/authentication failures, `64` for command usage errors and `78` for invalid configuration.

## Configuration and secrets

The optional configuration file is `/config/outpost.yaml`. The data directory is `/data`; override it with `OUTPOST_DATA_DIR`. Every secret supports an adjacent `_FILE` environment variable. File contents are read once, registered with the secret redactor and never written to logs.

Extract authentication uses API token, client credentials or the configured OIDC device flow. Cloud sources use read-only Google Drive and Dropbox scopes. Required Extract permissions are `extract.ingest` and `extract.delete`; deployments without own-job read support may additionally require `extract.admin` as an explicit transition workaround.

For a Google Drive service account, set `auth: service-account`, share the folder with the service-account email and provide `OUTPOST_SOURCE_<ID>_GDRIVE_SA_KEY_FILE`. The Google client secret is supplied through `OUTPOST_GDRIVE_CLIENT_SECRET` or its `_FILE` variant.

For Dropbox Docker login, use the no-redirect code-paste flow. For Google Drive, copy the complete redirected URL from the browser address bar. A running daemon watches credential files and picks up a new token without a restart.

## Access control

A source can carry a static access control list that the Outpost sends to Extract on every ingest, so documents become visible only to the listed accounts and groups:

```yaml
sources:
  - type: local
    id: hr
    path: /sources/hr
    acl:
      users:
        - alice@example.com
      groups:
        - hr-staff
        - management
```

An adapter may also supply a per-document ACL (for example, a cloud drive that exposes sharing information); that per-document list wins over the source's `acl`. Sources without any ACL are ingested without access headers and keep Extract's default visibility.

Extract applies the access list as requested only when the Outpost token carries the scope `extract.acl.assign`; without it, Extract intersects the list with the identity of the token, which for a service token is empty, and the document becomes visible tenant-wide. The Outpost therefore checks the `X-ACL-Applied` response header of every item that has an access list: unless it says `assigned` (a missing header from an older Extract counts as not applied), the item fails with `Extract did not apply the requested access list`, the document is deleted again (this needs the scope `extract.delete`; if the delete fails, the error says so), and the next run retries the item. Grant the scope to the token, then re-sync the affected sources. Items without any access list are not affected.

When the effective ACL of a document changes — the source list is edited or a per-document list differs — the Outpost re-uploads the document so Extract applies the new access list. Content that did not change is otherwise skipped. Sync states written before this feature carry no ACL digest and are treated as "unknown": they do not trigger a mass re-upload, and the digest is recorded with the next real update.

## Duplicate detection and document attributes

`dedup` on a source sets the duplicate detection Extract applies to its documents:

```yaml
sources:
  - type: local
    id: client-notes
    path: /sources/client-notes
    dedup: "off"
```

- `auto` (default) skips the same file, the same text, and a near-identical text of the same document;
- `exact` skips the same file and the same text only;
- `off` indexes every document. Use it when separate documents may legitimately hold the same text and each must be findable on its own; `auto` indexes such a text once and records the other places as additional sources.

`tags` and `metadata` of a source apply to all its documents. An adapter may add a title, tags, metadata and a version per document: its tags are added to the source's, its metadata wins key by key, and its title replaces the file name as the title (the file name still tells Extract the format). When these, or the link of a document that has any of them, change while the content does not, the Outpost sends the document again, with detection off for that one upload, because Extract would otherwise skip it as already indexed. Editing the `tags` or `metadata` of a source in the configuration does not re-send its documents; the new values arrive with each document's next change.

## SharePoint and OneDrive

The `sharepoint` source mirrors a SharePoint Online document library or a OneDrive for Business account through Microsoft Graph. Authentication is OAuth2 client credentials against `https://login.microsoftonline.com/<tenantId>/oauth2/v2.0/token` with the scope `https://graph.microsoft.com/.default`; the app secret (or certificate) is read from a file only and never appears in the configuration itself.

```yaml
sources:
  - type: sharepoint
    id: team-docs
    tenantId: 11111111-2222-3333-4444-555555555555
    clientId: 66666666-7777-8888-9999-aaaaaaaaaaaa
    clientSecretFile: /run/secrets/sharepoint-secret # or certificateFile: /run/secrets/sharepoint-cert.pem
    siteUrl: https://contoso.sharepoint.com/sites/team
    library: Shared Documents
    # Alternatively address the drive directly:
    # driveId: b!xxxxxxxxxxxxxxxxxxxx
    aclFromPermissions: true
    aclGroupMap:
      graph-group-object-id: team-a
```

The library is addressed either by `driveId` or by `siteUrl` plus `library` (the drive whose `name` matches). Listing uses the Graph delta endpoint: the first run performs a full scan, every later run reuses the stored delta link. Such a run lists changes only: items it does not mention stay as they are, and items reported as deleted follow `mirrorDelete` (removed when it is on, marked `deleted-in-source` otherwise).

Required Graph **application** permissions: `Sites.Selected` (recommended — grant the app read access to exactly the sites it mirrors, which an administrator does per site) or, as a broader alternative, `Files.Read.All`. When `aclFromPermissions: true` reads item permissions, the app additionally needs `Sites.Read.All` (or `Sites.Selected` with the read right granted on the site).

With `aclFromPermissions: true`, each item's permissions become its access list: users are taken from `grantedToV2.user.email` (falling back to `userPrincipalName`, lowercased) and groups from `grantedToV2.group.id`, mapped through `aclGroupMap` — group ids without a mapping entry are kept unchanged. Sharing links (`link` facets) are never adopted. An item without a single mappable user or group (shared only via links, or only to identities that cannot be mapped) is **not** ingested: the Outpost logs `sharepoint.item_skipped_no_acl` with the item id and a reason (`link_only` or `no_mappable_permissions`) and a copy synced earlier with a broader access list is removed, even with `mirrorDelete` off, because access was revoked. An empty access list would make the document visible to everyone in the tenant. Permission changes in SharePoint take effect with the next sync of the item.

## Outline

The `outline` source syncs the published pages of an [Outline](https://www.getoutline.com) wiki.

```yaml
sources:
  - type: outline
    id: wiki
    url: https://wiki.example.com
    tokenFile: /run/secrets/outline-token
    dedup: "off"
    acl:
      groups: [staff]
    aclGroupMap:
      Engineering: team-engineering
    exclude:
      - "Archive/**"
```

The token is an Outline API key. It sees what its user sees, so use an account that can read every collection to be synced. The Outpost only reads, except for its own webhook subscription (see below).

**Pages.** Each page is uploaded as Markdown with its title, its revision as the version, the collection as a tag, and the metadata `collection_name` and `path`. Links inside the wiki become absolute, and the document links back to the page, so a search hit opens it. Pages without text are left out. `include` and `exclude` match `<collection>/<parent>/<title>`; a slash in a title is written as `-`. Use `dedup: "off"`: wikis hold separate pages with the same text, and with `auto` a small edit can be skipped as near-identical.

**Access.** `acl` is required. It applies to the collections the whole workspace can read. With `aclFromPermissions: true` (default) a private collection gets the groups it is shared with, translated through `aclGroupMap` (key: Outline group name or id). A group without an entry does not count, members added one by one and access granted on a single page are not carried over. A private collection without a mapped group is **not** uploaded: the Outpost logs `outline.collection_skipped_no_acl`, and copies synced earlier are removed even with `mirrorDelete` off. With `aclFromPermissions: false` no private collection is synced. Permission changes take effect with the next sync.

**Files.** With `attachments: true` (default) files linked from a page that Extract can read are synced as documents of their own, with the access list of the page and a link to it. Other files stay a link.

**Images.** With `embedImages: true` the images of a page are sent inside the Markdown file (PNG, JPEG, GIF, WebP; up to 10 MiB each and 40 MiB per page). Switch it on only when Extract reads embedded images; an older one would index the encoded bytes as text. An image that cannot be loaded stays a link and is logged as `outline.image_not_embedded`. Without the option all images stay links. Changing it sends the pages with images again.

**Deletions.** Every run lists the whole wiki. Pages that were deleted, archived or unpublished follow `mirrorDelete`. When pages keep changing while they are listed, the run ends as incomplete and deletes nothing.

**Webhooks.** By default a change arrives with the next interval sync. With `webhook: true` the wiki announces changes and the sync starts about 15 seconds after the last one, or after two minutes while changes keep coming:

```yaml
webhooks:
  publicUrl: https://sync.example.com/outpost   # how the wiki reaches the receiver
  bind: 0.0.0.0                                 # default 127.0.0.1
  port: 8788                                    # default
sources:
  - type: outline
    id: wiki
    webhook: true
    # ...
```

The receiver speaks plain HTTP, so put a reverse proxy with TLS in front of it that passes the path on unchanged; the wiki delivers to `<publicUrl>/outline/<sourceId>`. An address in a private network has to be allowed in Outline (`ALLOWED_PRIVATE_IP_ADDRESSES`).

`daemon` sets up the webhook itself: at start and every hour it looks for a subscription with this address, creates a missing one, and repairs one that is switched off, lacks events or has another secret. This needs the API token of an Outline administrator; if the token has scopes, `webhookSubscriptions.list`, `.create` and `.update` must be among them. A failure is logged as `webhook.subscription_failed` and retried, and the sync keeps running. The signing secret is generated and kept in the credential store below `/data`. Setting `webhook: false` closes the receiver but leaves the subscription in Outline; delete it there.

A delivery only starts the normal run. Its content is never used, and one without a valid, recent signature gets `401`. Changes to permissions and groups are announced as well. Keep the interval sync: it picks up what a lost delivery missed.

## Safe deletion

With `mirrorDelete: true`, the Outpost pauses a deletion when the candidate set is large. Confirm the exact candidate hash with:

```sh
atf-outpost confirm-deletes <sourceId>
```

A source with `needs-authorization` remains HTTP `200` on `/healthz` so an orchestrator does not restart a healthy container. `once` returns exit code `1` for that source state.

## Desktop sidecar

The Tauri host creates a fresh 32-byte IPC token, passes it on the sidecar's first stdin line and verifies the first stdout line:

```json
{"event":"ready","port":12345}
```

The host binds the keychain bridge to the sidecar's stdio protocol. Tokens are kept in the OS keychain service `me.abillify.atf-outpost`; they are not exposed to the WebView or written to disk.
