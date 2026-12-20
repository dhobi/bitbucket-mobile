# Bitbucket Mobile

A minimal, mobile-first web client for Bitbucket Cloud: see your repositories, the build state of the main branch,
running pipelines and step logs, and stop a pipeline from your phone.

Plain HTML/CSS/JS with no build step and no dependencies. It runs in two ways:

| Mode | How | Sign-in options |
|---|---|---|
| **With the server** (recommended) | `node server.js`, or deployed to Render | Sign in with Bitbucket (OAuth) or API token |
| **Static only** | Any static host (GitHub Pages, `npx serve .`) | API token only |

## Features
- **Repositories:** the repositories of all your workspaces (or of one workspace), most recently updated first.
  - Search and filter chips: All, Running, Failed, Pinned.
  - Each row has a status dot and a mini history of the last 8 runs.
  - Running repositories name the step that is executing.
  - Swipe a row to the left (or right-click / long-press it) to pin it or open it in Bitbucket. Pinned repositories are stored in this browser.
- **Repository view:**
  - Status card for the main branch with the last commit and a duration chart of the recent runs.
  - Running pipelines with step progress. Swipe one to the left to stop it.
  - Recent runs grouped by day.
- **Pipeline view:**
  - Status with a live timer, and a step timeline.
  - A dark log panel with step tabs (swipe sideways to switch steps).
  - A **Stop pipeline** button at the bottom.
  - The view refreshes every 5 seconds while the pipeline runs.
- **Step logs:** the app loads the last 64 KB first, and you can load the full log. Logs of running steps update live.
- **Pull down to refresh** on every page; light and dark mode follow the system.

## Quick start

```sh
node server.js          # Node 20+, http://0.0.0.0:8080 (reachable from your phone on the same network)
```

Open the address on your phone and sign in with an API token (see [Sign-in](#sign-in)).
For "Sign in with Bitbucket", see [Sign in with Bitbucket](#sign-in-with-bitbucket-oauth).

Without the server, serve the folder statically, for example with `npx serve .` or `python3 -m http.server 8080`.
The browser then calls `api.bitbucket.org` directly, which allows CORS. If your browser blocks loading step logs
in this mode, use the server: the app then loads logs through it automatically.

## Sign-in

### API token
Works in both modes.

- **Atlassian API token (personal):** enter the token **and** your Atlassian account e-mail address (Basic auth).
- **Repository, project or workspace access token:** enter only the token (Bearer auth).
  For a workspace token, also enter the workspace.

Required scopes: `read:workspace:bitbucket` (to list your workspaces), `read:repository:bitbucket`, `read:pipeline:bitbucket`,
and `write:pipeline:bitbucket` (to stop runs). Access tokens cannot list workspaces: enter the workspace for them.

The token stays in the browser: in sessionStorage, or in localStorage if "Remember on this device" is checked
(unencrypted, so only use that on your own device). The browser sends it directly to `api.bitbucket.org`;
it never passes through this app's server. If Bitbucket's servers block the browser from loading a step log,
the app says so and links to the pipeline in Bitbucket.

### Sign in with Bitbucket (OAuth)
Needs the server. The app then shows the repositories of the signed-in Bitbucket account.

1. In Bitbucket, open **Workspace settings → OAuth consumers → Add consumer**.
   - **Callback URL:** `<PUBLIC_URL>/auth/callback`, for example `http://192.168.1.20:8080/auth/callback`
   - **Permissions:** Account *Read* (lists your workspaces), Repositories *Read*, Pipelines *Read* and *Write* (Write is needed to stop runs)
2. Start the server with the consumer's key and secret:

   ```sh
   BITBUCKET_CLIENT_ID=<key> BITBUCKET_CLIENT_SECRET=<secret> \
   SESSION_SECRET=<long random string> PUBLIC_URL=http://192.168.1.20:8080 node server.js
   ```

   `PUBLIC_URL` must match the callback URL exactly. The server prints the callback URL it expects on startup.

If the key and secret are not set, the app shows token login only.

## Configuration

All settings are environment variables of `server.js`:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | Listen port (Render sets it automatically) |
| `HOST` | `0.0.0.0` | Listen address, `127.0.0.1` for local use only |
| `BITBUCKET_CLIENT_ID` | – | OAuth consumer key; together with the secret, it enables "Sign in with Bitbucket" |
| `BITBUCKET_CLIENT_SECRET` | – | OAuth consumer secret |
| `SESSION_SECRET` | random at startup | Key for the encrypted session cookie. Without it, everyone signs in again after a restart. |
| `PUBLIC_URL` | `RENDER_EXTERNAL_URL`, else `http://localhost:PORT` | Address the browser uses to reach the server; the OAuth callback is `PUBLIC_URL/auth/callback` |

Never commit the client secret or the session secret.

## Deploy to Render
The repository has a Render Blueprint (`render.yaml`). It creates a free web service in Frankfurt with a health check
at `/healthz`, has Render generate `SESSION_SECRET`, and takes the public URL from Render's `RENDER_EXTERNAL_URL`.

1. In Render: **New → Blueprint**, connect this repository and choose the `main` branch.
2. Render asks for `BITBUCKET_CLIENT_ID` and `BITBUCKET_CLIENT_SECRET`. Leave them empty for now and click **Apply**.
   Token login works right away.
3. Once the service is live, note its URL, e.g. `https://bitbucket-mobile.onrender.com`.
   The server log also prints the exact callback URL.
4. In Bitbucket, create the OAuth consumer (see above) with callback URL `https://<your-service>.onrender.com/auth/callback`.
5. In Render, open the service's **Environment** tab, enter the key and secret, and save.
   Render redeploys, and "Sign in with Bitbucket" appears.

Notes:
- On the free plan, the service sleeps after 15 minutes without traffic. The first request afterwards takes up to a minute.
  Users stay signed in.
- For a custom domain, also set `PUBLIC_URL=https://your.domain` and use that domain in the OAuth callback URL.
- Every push to `main` deploys automatically.

## Security
- **API tokens never reach the server.** With the token sign-in, the browser talks to `api.bitbucket.org` directly.
- **OAuth tokens never reach page scripts.** The server stores the access and refresh tokens AES-256-GCM-encrypted
  in an HttpOnly, SameSite=Lax session cookie (30 days; on HTTPS `Secure` and `__Host-` prefixed) and renews access tokens
  automatically. Separate keys for the session and the login state are derived from `SESSION_SECRET` with HKDF.
- **CSRF protection:** API calls and sign-out need a custom request header, which other websites cannot send.
  The OAuth `state` is bound to the browser that started the login and works only once. Logins cannot be started from other sites.
- **Restricted proxy:** the server only forwards signed-in sessions, and only the API calls the app makes
  (listing workspaces and repositories, reading pipelines, steps, logs and commits, stopping a pipeline).
  Everything else, such as merging pull requests, is refused. Redirects are followed only for step logs and only to
  public HTTPS hosts. Responses are streamed and cut off at 20 MB, upstream calls time out after 30 s.
- **Rate limits** per client IP: 600 API calls a minute (8 at a time) and 30 sign-in requests a minute.
- **Robust request handling:** malformed URLs, cookies and oversized headers get an error response, not a crash.
- **Signing out** deletes the session cookie and blocks the session on the server, so a copied cookie stops working.
  This block is kept in memory, so a server restart forgets it. To revoke the app's access completely,
  remove it in your Bitbucket account settings.
- **Security headers:** Content-Security-Policy without inline scripts or styles (also as a `<meta>` tag for static hosting),
  `frame-ancestors 'none'`, `nosniff`, `no-referrer`, and HSTS over HTTPS. `connect-src` allows any HTTPS host because
  Bitbucket redirects step logs to storage hosts that it does not document.
- Login errors are shown as fixed messages, never as text taken from the URL.

## Files

| File | Purpose |
|---|---|
| `index.html`, `style.css`, `app.js` | The app (hash routing, no framework) |
| `server.js` | Static files, API proxy, OAuth login, sessions |
| `render.yaml` | Render Blueprint |
| `package.json` | Node version and start script for hosting platforms |

---
Created with the help of Claude Code (AI).
