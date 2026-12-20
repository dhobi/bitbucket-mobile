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
node server.js          # Node 20+ (Render uses Node 22), http://0.0.0.0:8080 (reachable from your phone on the same network)
```

Open the address on your phone and sign in with an API token (see [Sign-in](#sign-in)).
For "Sign in with Bitbucket", see [Sign in with Bitbucket](#sign-in-with-bitbucket-oauth).

Without the server, serve the folder statically, for example with `npx serve .` or `python3 -m http.server 8080`.
The browser then calls `api.bitbucket.org` directly, which allows CORS. The page carries its Content-Security-Policy
as a `<meta>` tag, so it also applies there.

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

Any Bitbucket user can sign in to a server that has OAuth configured. They only see what their own account can see,
but their requests run through your server (see [Known limits](#known-limits)).

## Configuration

All settings are environment variables of `server.js`:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | Listen port (Render sets it automatically) |
| `HOST` | `0.0.0.0` | Listen address, `127.0.0.1` for local use only |
| `BITBUCKET_CLIENT_ID` | – | OAuth consumer key; together with the secret, it enables "Sign in with Bitbucket" |
| `BITBUCKET_CLIENT_SECRET` | – | OAuth consumer secret |
| `SESSION_SECRET` | random at startup | Secret from which the cookie keys are derived. Use at least 32 random characters (the server warns otherwise). Without it, everyone signs in again after a restart; changing it signs everyone out. |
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
  Users stay signed in, but the server forgets which sessions were signed out (see [Known limits](#known-limits)).
- Behind Render's proxy the server reads the client IP for rate limits from `X-Forwarded-For` (only when `RENDER` is set,
  which Render does automatically).
- For a custom domain, also set `PUBLIC_URL=https://your.domain` and use that domain in the OAuth callback URL.
- Every push to `main` deploys automatically.

## Security

### Credentials
- **API tokens never reach the server.** With the token sign-in, the browser sends the token only to
  `api.bitbucket.org/2.0`, including for paged results. If Bitbucket blocks the browser from loading a step log,
  the app shows a message instead of retrying through the server.
- **OAuth tokens never reach page scripts.** The server stores the access and refresh tokens AES-256-GCM-encrypted
  (16-byte authentication tag) in HttpOnly, SameSite=Lax session cookies: 30 days, and on HTTPS `Secure` with the
  `__Host-` prefix. Access tokens are renewed automatically.
- **Separate keys:** the session and the login state use different keys, derived from `SESSION_SECRET` with HKDF.

### Sign-in and sign-out
- **Login CSRF:** the OAuth `state` is bound to the browser that started the login, expires after 10 minutes and works
  only once. The callback checks it before anything else, so a link from another site cannot cancel a login.
  Logins cannot be started from other sites.
- **Fixed error messages:** login errors reach the page as fixed codes (`denied`, `state`, `failed`), never as text from
  the URL, and the server never logs free text from the callback URL.
- **Signing out** needs the same custom header as API calls (so other sites cannot sign you out), deletes the session
  cookies and blocks the session on the server, so a copied cookie stops working. The app tells you if signing out failed.
  To revoke the app's access completely, remove it in your Bitbucket account settings.

### Server and proxy
- **CSRF:** API calls with the session cookie need a custom request header, which other websites cannot send
  without a CORS preflight that the server never allows.
- **Restricted proxy:** only signed-in sessions, and only the API calls the app makes: listing workspaces and
  repositories, reading pipelines, steps, logs and commits, and stopping a pipeline (the only POST). Everything else,
  such as merging pull requests or downloading source files, is refused.
- **Redirects** are followed only for step logs, only over HTTPS, and only to host names that resolve to public
  addresses. The token is never sent to another host.
- **Resource limits:** responses are streamed and cut off at 20 MB. Bitbucket must answer within 30 s, and a transfer
  ends after 30 s without data.
- **Rate limits** per client IP: 600 API calls a minute (8 at a time), 30 sign-in requests a minute, 300 app starts a minute.
- **Robust request handling:** malformed URLs, cookies and oversized headers get an error response, not a crash.
- **Static files:** only `index.html`, `app.js` and `style.css` are served.

### Browser protections
- **Content-Security-Policy** without inline scripts or styles, `frame-ancestors 'none'`, `base-uri 'none'`,
  `form-action 'self'`. It is also embedded as a `<meta>` tag for static hosting.
- **Other headers:** `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`,
  `Permissions-Policy`, `nosniff`, `Referrer-Policy: no-referrer`, and HSTS over HTTPS.
- **Untrusted data:** everything that comes from Bitbucket (names, commit messages, logs) is escaped before it is shown.

### Known limits
- **Anyone with a Bitbucket account can sign in** to a server with OAuth configured. They see only their own data,
  but use your server's bandwidth and rate limits.
- **Sign-out blocks are kept in memory.** A restart, which on Render's free plan happens after every idle period,
  forgets them, so a copied session cookie can work again until it expires (30 days).
- **Rate limits on Render** assume that the last `X-Forwarded-For` entry is the client. This has not been verified;
  if it is wrong, all visitors share one limit.
- **`connect-src` allows any HTTPS host**, because Bitbucket redirects step logs to storage hosts it does not document.
- **"Remember on this device"** stores the API token unencrypted in the browser's localStorage.
- **Deploys:** every push to `main` deploys automatically, so protect the branch.

## Files

| File | Purpose |
|---|---|
| `index.html`, `style.css`, `app.js` | The app (hash routing, no framework) |
| `server.js` | Static files, API proxy, OAuth login, sessions |
| `render.yaml` | Render Blueprint |
| `package.json` | Node version (22.x) and start script for hosting platforms |

---
Created with the help of Claude Code (AI).
