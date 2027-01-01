# IMUCET Question Manager — Cloudflare Worker

This is a JavaScript webhook version of the IMUCET Question Manager. It is designed for Cloudflare Workers and uses the existing Supabase `public.questions` table.

## Features

- Telegram webhook receiver at `POST /telegram`
- `/start`, `/help`, `/myid`, `/pending`, `/approve ID`, `/reject ID`, `/publish ID`
- Text questions sent privately to the bot are stored as `pending`
- SHA-256 duplicate detection using the existing `content_hash` column
- Approval and rejection update the existing `status` column
- Publishing sends approved questions to `DESTINATION_GROUP_ID` and sets `published_at`
- Only the configured owner can submit questions and use management commands
- `/myid` responds in a private chat so the owner can obtain their numeric Telegram ID

## Important compatibility notes

The project uses the exact table and column names from the supplied `supabase_schema.sql`:

- `id`
- `question`
- `category`
- `status`
- `content_hash`
- `submitted_by`
- `created_at`
- `published_at`

It does not require a new table or SQL migration.

The original Python project used Telegram long polling. This version uses a Telegram webhook, which is suitable for Cloudflare Workers. Do not run the old Python polling bot at the same time as this webhook bot.

This version accepts text messages and text captions. It does not download or store photos, PDFs, or other media.

## 1. Create the Worker

1. In Cloudflare Dashboard, open **Workers & Pages**.
2. Create a Worker, or open the Worker already created for this project.
3. Connect this project repository or deploy this project using Wrangler.
4. Configure the Worker entry point as `src/index.js` and use `wrangler.jsonc`.
5. The project does not use a static assets directory.

If using Cloudflare's Git integration, set:
- Build command: `npm install`
- Deploy command: `npx wrangler deploy`
- Root directory: the folder containing `wrangler.jsonc`

Do not use `pip install -r requirements.txt`. That command belongs to the old Python project.

## 2. Add Worker secrets

In the Worker settings, open **Settings → Variables and Secrets** (the exact label may vary). Add these as secrets where possible:

- `TELEGRAM_BOT_TOKEN` — token from BotFather
- `SUPABASE_SECRET_KEY` — server-side Supabase secret/service-role key; never expose it in browser code or GitHub
- `WEBHOOK_SECRET` — a random secret string of at least 32 characters

Add these as variables:

- `DESTINATION_GROUP_ID` — destination Telegram group ID
- `OWNER_TELEGRAM_ID` — your numeric Telegram user ID
- `SUPABASE_URL` — Supabase project URL

Never put real credentials in `wrangler.jsonc`, source code, GitHub, or screenshots. Never send credentials in chat.

## 3. Deploy

After the source files and secrets are configured, deploy the Worker. Its public URL will look like:

`https://imucet-question-manager.<your-subdomain>.workers.dev`

The webhook endpoint is:

`https://imucet-question-manager.<your-subdomain>.workers.dev/telegram`

Opening the root URL should return a small JSON health response.

## 4. Set Telegram webhook

Use the Worker URL and the exact same `WEBHOOK_SECRET` value configured in Cloudflare.

The Bot API request is:

`https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook`

Send it as an HTTPS POST with these JSON fields:

```json
{
  "url": "https://YOUR-WORKER-URL/telegram",
  "secret_token": "YOUR_WEBHOOK_SECRET",
  "allowed_updates": ["message"]
}
```

For a beginner-friendly way, use PowerShell after replacing the placeholders locally. Do not paste a real token into chat or commit it:

```powershell
$token = Read-Host "Enter Telegram bot token"
$workerUrl = Read-Host "Enter full Worker webhook URL"
$secret = Read-Host "Enter the same WEBHOOK_SECRET used in Cloudflare"

$body = @{
  url = $workerUrl
  secret_token = $secret
  allowed_updates = @("message")
} | ConvertTo-Json

Invoke-RestMethod -Method Post `
  -Uri "https://api.telegram.org/bot$token/setWebhook" `
  -ContentType "application/json" `
  -Body $body
```

A successful response should include `"ok": true`.

To inspect webhook status without sharing the token, run locally:

```powershell
Invoke-RestMethod -Uri "https://api.telegram.org/bot$token/getWebhookInfo"
```

## 5. Test

1. Open the bot's private chat and send `/start`.
2. Send `/myid` and check that it returns your numeric Telegram ID.
3. Send a test question.
4. Send `/pending` and note its ID.
5. Send `/approve ID`.
6. Send `/publish ID`.
7. Confirm that the question appears in your destination group and its Supabase status becomes `published`.

Only submit and publish content you have permission to share.

## 6. Troubleshooting

- **401 Unauthorized:** `WEBHOOK_SECRET` in Cloudflare does not match the secret used when setting the Telegram webhook.
- **No response:** check Worker Logs, verify the webhook URL ends in `/telegram`, and check `getWebhookInfo`.
- **Supabase errors:** verify `SUPABASE_URL` and the server-side `SUPABASE_SECRET_KEY`; do not paste either secret into chat.
- **Question not accepted:** verify `OWNER_TELEGRAM_ID` matches the numeric ID returned by `/myid`.
- **Publishing fails:** verify the bot is an administrator in the destination group and that `DESTINATION_GROUP_ID` is correct.
- **Duplicate message:** the `content_hash` column has a unique constraint, so identical normalized text is only stored once.

## Security

- Keep the GitHub repository private.
- Store secrets in Cloudflare Worker secrets, not GitHub.
- Do not expose the Supabase secret/service-role key to clients.
- Use a strong random `WEBHOOK_SECRET`.
- Keep only one active Telegram update receiver for this bot. Once webhook mode is enabled, stop the old Python polling process.
