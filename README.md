# Bitbucket Mobile

A minimal, mobile-first Bitbucket Cloud client. Pure static HTML/CSS/JS with no build step and no backend.
The browser talks directly to `api.bitbucket.org`, which allows CORS.

## Features
- Lists all repositories you are a member of (or the repositories of one workspace), with a filter
- Repository view: build state of the main branch, active pipelines, recent runs
- Pipeline view: status, steps, and a **Stop pipeline** button; updates every 5 s while running
- Step logs: tap a step to open its log. The app loads the last 64 KB first, and you can load the full log.
  Logs of running steps update live.

## Run
Serve the folder with any static web server, for example:

```sh
npx serve .            # or: python3 -m http.server 8080
```

You can also host it on GitHub Pages or any other static host. HTTPS is recommended.

### Optional: local proxy for step logs
If the browser cannot load step logs directly (a blocked cross-origin request), run the bundled server instead.
It serves the app and forwards `/api/2.0/*` to `api.bitbucket.org`. The app switches to it automatically when needed.

```sh
node server.js                       # http://0.0.0.0:8080, reachable from your phone on the same network
HOST=127.0.0.1 PORT=3000 node server.js
```

The proxy stores nothing. It only forwards the token your browser sends with each request.

## Sign in with Bitbucket (needs `server.js`)
With the bundled server you can sign in with your Bitbucket account instead of pasting a token.
The app then shows the repositories of the signed-in account.

1. In Bitbucket, open **Workspace settings → OAuth consumers → Add consumer**.
   - **Callback URL:** `<PUBLIC_URL>/auth/callback`, for example `http://192.168.1.20:8080/auth/callback`
   - **Permissions:** Account *Read*, Repositories *Read*, Pipelines *Read* and *Write* (Write is needed to stop runs)
2. Start the server with the consumer's key and secret:

   ```sh
   BITBUCKET_CLIENT_ID=<key> BITBUCKET_CLIENT_SECRET=<secret> \
   PUBLIC_URL=http://192.168.1.20:8080 node server.js
   ```

   `PUBLIC_URL` is the address your phone uses to reach the server, and it must match the callback URL exactly.
   Use HTTPS when the server is reachable beyond your own network (the session cookie is then marked `Secure`).

How it works: the server runs the OAuth 2.0 authorization code flow and keeps the access and refresh tokens in memory.
It renews access tokens automatically. The browser only gets an HttpOnly session cookie (30 days), and every API call goes through the server.
After a server restart, users sign in again. Never commit the client secret.

When the server is not configured for OAuth, or the app runs on a plain static host, only token login is shown.

## Token
- **Atlassian API token (personal):** enter the token **and** your Atlassian account e-mail address (Basic auth).
- **Repository, project or workspace access token:** enter only the token (Bearer auth). For a workspace token, also enter the workspace.

Required scopes: `read:repository:bitbucket`, `read:pipeline:bitbucket`, and `write:pipeline:bitbucket` (to stop runs).
The token stays in this browser only: in sessionStorage, or in localStorage if "Remember" is checked.
