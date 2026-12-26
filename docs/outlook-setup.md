# Setting up the direct Outlook link

One-time setup by the owner of the deployment. Until it is done, the link stays
hidden in Settings.

## 1. Register the app with Microsoft

Needs an Azure account (azure.microsoft.com). Registering an app costs nothing.

1. Go to <https://entra.microsoft.com> → **App registrations** → **New registration**.
2. Name: `Floreren`. Members see this name when they sign in.
3. Supported account types: **Any Entra ID Tenant + Personal Microsoft accounts**.
4. Redirect URI: platform **Web**, `https://floreren.app/outlook-connected`.
   Not "Single-page application": that kind of sign-in lapses after a day.
5. After registering, copy the **Application (client) ID**.
6. **Certificates & secrets** → **New client secret**. Pick the longest expiry
   and copy the **Value**, not the Secret ID. It is shown once.

Permissions need no setup: the app asks for `Calendars.ReadWrite` at sign-in.

## 2. Give both to Floreren

On your own computer. Never put the secret in the repo, an issue or a chat.

```bash
flyctl secrets set OUTLOOK_CLIENT_ID=... OUTLOOK_CLIENT_SECRET=... -a floreren-api
```

The app restarts by itself. The link then appears under Settings → Connections.

## When the client secret expires

Syncing stops for everyone and the Fly log says `Outlook app registration
refused`. Make a new secret (step 1.6) and set it again. Nobody has to reconnect
unless it takes longer than about 90 days.

## Local development

Add `http://localhost:5173/outlook-connected` as a second Web redirect URI, and
set `OUTLOOK_REDIRECT_URI` to it in `backend/.env` next to the two values above.
