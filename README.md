# Bitbucket Mobile

A small, mobile-first web app for Bitbucket Cloud. See your repositories and whether their builds are green,
follow running pipelines and their logs, and stop a pipeline from your phone.

Sign in with your Bitbucket account, or with an API token.

## Deploy to Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/dhobi/bitbucket-mobile)

1. Click the button. Render reads `render.yaml` and sets everything up (free plan).
   This repository is private: install [Render's GitHub App](https://github.com/apps/render) on it first.
2. Render asks for `BITBUCKET_CLIENT_ID` and `BITBUCKET_CLIENT_SECRET`. Leave them empty for now;
   sign-in with an API token works right away.
3. For "Sign in with Bitbucket", add an OAuth consumer in Bitbucket
   (**Workspace settings → OAuth consumers → Add consumer**):
   - Callback URL: `https://<your-service>.onrender.com/auth/callback`
   - Permissions: Account *Read*, Repositories *Read*, Pipelines *Read* and *Write*

   Then enter its key and secret in the service's **Environment** tab in Render.

## Run locally

```sh
node server.js    # Node 20+, http://localhost:8080
```

For "Sign in with Bitbucket" locally, also set `BITBUCKET_CLIENT_ID`, `BITBUCKET_CLIENT_SECRET`, `SESSION_SECRET`
and `PUBLIC_URL`.

## Security

- API tokens stay in your browser and go only to Bitbucket.
- With "Sign in with Bitbucket", the server keeps the tokens in an encrypted cookie that page scripts can't read.
- The server only passes on the few API calls the app needs.
- Known limit: anyone with a Bitbucket account can sign in to your instance and see their own repositories.

---
Created with the help of Claude Code (AI).
