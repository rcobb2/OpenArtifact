# Colgate App Foundry — deployment

Turns OpenArtifact into a campus discovery gallery at `https://<FOUNDRY_HOST>`, behind
institutional Google Workspace SSO, with a publisher MCP that Claude for Enterprise calls to deploy
generated apps onto Google Apps Script.

```
                        ┌──────────────────── container host ────────────────────┐
 Browser (@colgate.edu) ┼─► caddy :443                                            │
                        │     ├─ /dex*     ─► dex ──► Google Workspace (hd lock)  │
                        │     ├─ /mcp*     ─► publisher-mcp ──► Apps Script API    │
                        │     ├─ /link/*   ─► publisher-mcp (Google consent)       │
 Claude for Enterprise ─┼─────┘                                                    │
                        │     └─ /*        ─► oauth2-proxy ──► openartifact :4747  │
                        └────────────────────────────────────────────────────────┘
```

Only Caddy publishes ports. The gallery has no host port at all and cannot be reached without a
valid `@colgate.edu` session.

## Production: foundry.colgate.edu on podman02

Production does not use this Compose file. It runs the same containers as Podman quadlets, split
the way every other app on podman02 is:

| Piece | Lives in | Owns |
|---|---|---|
| Images | this repo, `foundry` branch, `.github/workflows/foundry-images.yml` | `ghcr.io/rcobb2/foundry-{gallery,publisher,worker}:<sha>` |
| Infra | `ansible-servers` `linux/apps/foundry.yml` | host Caddy site, the `foundry.colgate.edu` + `*.foundry.colgate.edu` cert (acme.sh, Certinext, EIP DNS-01), Podman networks, data dirs |
| Deploy access | `ansible-servers` `linux/apps/foundry-ci-deploy-access.yml` | the `gh-deploy-foundry` user and its exact sudo rights |
| What runs | private `rcobb2/foundry-deploy` (moves to ColgateUniversity once org fine-grained PATs are approved for its runner) | quadlet units pinned to an image SHA, Podman secrets from BWS, this `Caddyfile` and `dex.yaml` fetched at that SHA |
| DNS | `terraform-hyperv` `environments/podman` | `foundry` and `*.foundry` CNAMEs to podman02, internal and external |

The host Caddy terminates TLS and proxies everything to this `Caddyfile`, running as the
`foundry-edge` container on `127.0.0.1:8480` with `CADDY_TRUSTED_PROXIES=private_ranges`. Sections
2 and 3 below describe the Compose path; on podman02 the playbooks replace them.

---

## 1. Register the Google client

**Google Cloud Console** (Colgate org) → APIs & Services → Credentials → *Create OAuth client ID*

- Application type **Web application**, user type **Internal**
- Authorized redirect URIs:
  - `https://<FOUNDRY_HOST>/dex/callback` — sign-in
  - `https://<FOUNDRY_HOST>/link/google/callback` — Apps Script account linking
- Enable the **Apps Script API** on the project (Library → Apps Script API)
- Enable the **Sheets, Docs and Slides APIs** too, for the Studio's Docs connector
- Data Access scopes: `openid`, `email`, `drive.metadata.readonly`, `drive.file`, `script.projects`,
  `script.projects.readonly`, `script.deployments`, `script.deployments.readonly`,
  `drive.readonly`, `spreadsheets.readonly`, `presentations.readonly`. Everyone grants the
  read-only set so the gallery can list the Apps Script projects they own or are shared on (Drive
  metadata only, never contents) and `drive.file`, so saved snapshots become files in their Drive
  whose Google sharing decides who sees them; people who publish also grant the two write scopes; people who
  connect Docs in the Studio grant the last three, so the agent can read their files.

## 2. DNS and certificate

Ask the network team for two records pointing at the host:

- `foundry.colgate.edu`
- `*.foundry.colgate.edu` (per-app short names)

Request a UCC from CertiNext with **both** names as SANs. A wildcard does not cover the bare
`foundry.colgate.edu`, and it only covers one level. Generate the key and CSR on the host:

```bash
mkdir -p certs && chmod 700 certs
```

```bash
openssl req -new -newkey rsa:2048 -nodes -keyout certs/privkey.pem -out certs/foundry.csr \
  -subj "/CN=foundry.colgate.edu" \
  -addext "subjectAltName=DNS:foundry.colgate.edu,DNS:*.foundry.colgate.edu"
```

When it is issued, download the PEM with the full chain (leaf first, then intermediates) as
`certs/fullchain.pem`, and set `TLS_CERT_FILE=fullchain.pem` and `TLS_KEY_FILE=privkey.pem`.
With both empty, Caddy falls back to an ACME certificate for the bare host only.

Public certificates are capped at 200 days, dropping to 100 in March 2027, so renew with
acme.sh against Sectigo's ACME endpoint rather than by hand. Install into the same two files and
have it reload Caddy, which does not watch certificate files:

```bash
acme.sh --install-cert -d foundry.colgate.edu \
  --fullchain-file "$PWD/certs/fullchain.pem" --key-file "$PWD/certs/privkey.pem" \
  --reloadcmd "docker compose -f $PWD/docker-compose.yml exec -T caddy caddy reload --config /etc/caddy/Caddyfile --force"
```

`--force` matters: the Caddyfile has not changed, and without it Caddy skips the reload and keeps
serving the old certificate.

## 3. Bring the stack up

The secrets live in Bitwarden Secrets Manager. Render `.env` from them, keeping only the keys in
`.env.example`:

```bash
BWS_PROJECT_ID=<project uuid> ./render-env.sh
```

```bash
docker compose up -d --build
```

To try the stack on a laptop first, `BWS_PROJECT_ID=<uuid> ./local-up.sh` serves it on
<http://localhost:4747>. The Google client then also needs `http://localhost:4747/dex/callback` and
`http://localhost:4747/link/google/callback` as redirect URIs.

## 4. Verify

```bash
curl -s https://<FOUNDRY_HOST>/dex/.well-known/openid-configuration | head -20
```

Should return the OIDC discovery document with `"issuer": "https://<FOUNDRY_HOST>/dex"`. If this
404s, something stripped the `/dex` prefix — see the note in `Caddyfile`.

Then open `https://<FOUNDRY_HOST>` in a browser. Expect to land on Google's sign-in for
*Colgate Google Workspace* (Dex has one connector, so it skips its chooser). After the redirect the
gallery should show your address in the header chip.

Confirm the identity actually reaches the gallery:

```bash
docker compose exec openartifact wget -qO- --header='X-Forwarded-Email: you@colgate.edu' http://localhost:4747/api/me
```

And confirm a client **cannot** forge it — this must come back as your real address, not the
injected one:

```bash
curl -s https://<FOUNDRY_HOST>/api/me -H 'X-Forwarded-Email: president@colgate.edu' -b "$COOKIE"
```

## 5. Register the connector in Claude

Organization settings → Connectors → *Add custom connector*

- URL: `https://<FOUNDRY_HOST>/mcp`
- Authentication: **Sign in when needed**
- OAuth client: **Use your own OAuth client**
  - Client ID `claude-foundry`
  - Client secret: your `CLAUDE_MCP_CLIENT_SECRET`

Authentication settings cannot be changed after a connector is added — to correct them, remove the
connector and add it again.

Then package `plugin/colgate-app-builder` as an Organization Plugin and enable it for the pilot
group. Note that **Skills must be enabled** under Organization settings → Library → Policy, or
plugins stop working.

### OpenCode 2

Deploy the `opencode-foundry` public client from `dex.yaml` before signing in.
Merge these fields into `~/.config/opencode/opencode.json`, keeping any existing
skill paths and servers. Replace the checkout path and Foundry hostname:

```json
{
  "skills": { "paths": ["/path/to/openartifact/plugin/colgate-app-builder/skills"] },
  "mcp": {
    "servers": {
      "colgate-foundry": {
        "type": "remote",
        "url": "https://foundry.colgate.edu/mcp",
        "protocol": "legacy",
        "oauth": {
          "client_id": "opencode-foundry",
          "redirect_uri": "http://127.0.0.1:19876/callback",
          "scope": "openid email profile audience:server:client_id:claude-foundry"
        }
      }
    }
  }
}
```

In OpenCode, open `/mcps`, select `colgate-foundry`, and sign in. This client
uses PKCE and needs no shared secret.

## 6. Per-user prerequisite for Apps Script

Each person publishing to Apps Script must, once, visit
<https://script.google.com/home/usersettings> and turn **Google Apps Script API** to **On**.

This is a personal setting with no Workspace-admin override, and the Apps Script API returns an
opaque error without it. Put it in the pilot onboarding note.

---

## Things that look wrong but aren't

**Three well-known routes for one metadata document.** A path-bearing issuer makes an MCP client
try `/.well-known/oauth-authorization-server/dex`, then `/.well-known/openid-configuration/dex`,
then `/dex/.well-known/openid-configuration`. Dex serves only the last. The first two are shimmed
in the `Caddyfile`, because without them they hit the catch-all and return a sign-in redirect,
which can fail Claude's discovery before it reaches the URL that works.

**`handle /dex*`, not `handle_path`.** Dex derives its endpoint paths from the path component of
its `issuer`, so it really does serve at `/dex/...` and needs the prefix intact. Stripping it
breaks discovery.

**Caddy has a network alias of the public hostname.** oauth2-proxy must fetch
`https://<FOUNDRY_HOST>/dex/.well-known/openid-configuration` — the issuer URL has to match the
`iss` claim exactly, so it cannot use an internal name. Without the alias that lookup leaves the
host and must hairpin back through the edge firewall, which campus networks usually drop. The
alias resolves the name to Caddy on the internal bridge; the public certificate still validates.

**`env_file: .env` on the dex service.** Dex expands `$VAR` in its config file from *its own*
environment, not Compose's. Without this, every secret in `dex.yaml` becomes an empty string and
sign-in fails with a misleading "invalid client".

**The `request_header -X-Forwarded-Email` lines.** The gallery trusts those headers
(`TRUST_PROXY_AUTH=1`). Stripping client-supplied copies at the edge is the only thing standing
between that trust and trivial impersonation. Never expose port 4747 directly, and never remove
these lines.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `invalid client` on any sign-in | `env_file: .env` missing from the dex service, or a blank secret in `.env` |
| 404 on `/dex/.well-known/openid-configuration` | the `/dex` prefix is being stripped — use `handle`, not `handle_path` |
| Claude can't complete the connector OAuth flow | check all three well-known URLs above return 200 with `"issuer": "https://<FOUNDRY_HOST>/dex"`; a sign-in redirect on the first two means the shim routes are missing or ordered after the catch-all |
| oauth2-proxy exits with a discovery/timeout error | the caddy network alias is missing, or DNS for `FOUNDRY_HOST` does not resolve yet |
| Redirect loop at sign-in | `OAUTH2_PROXY_REVERSE_PROXY` not `true`, so redirect URLs are built as `http://` |
| Caddy cannot get a certificate | inbound :80 blocked; switch to DNS-01 or `tls internal` (see `Caddyfile`) |
| Apps Script publish fails with an opaque error | the user has not turned on the Apps Script API in their personal settings |
