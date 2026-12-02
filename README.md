# ZipReply

A free, self-hosted alternative to ManyChat's comment-to-DM. Someone comments a keyword on your Reel, and they get a DM with your link. It runs on Cloudflare's free tier and uses Meta's official Instagram API, so there's no monthly fee and nothing against Instagram's rules.

I built it for my own account ([@thealexyorgov](https://instagram.com/thealexyorgov)), where it sends the free guides from my Reels. In its first six weeks there it sent over 8,700 DMs.

## What it does

- **Comment to DM:** a keyword (or any comment) on a post or Reel sends the commenter a DM with a button link.
- **Public reply:** it answers the comment too ("Check your DMs 👀"), picking from a few variants so it doesn't look like a bot.
- **Follow gate (optional):** the link only goes to followers. Everyone else gets a "follow first" message with an "I followed ✅" button that checks again.
- **Keyword DMs:** someone DMs you the keyword and gets the same reply.
- **Once per person:** each person gets each link once, however many times they comment.
- **Rate limits handled:** DMs are capped under Meta's hourly limit, and anything over it goes into a queue that retries every 5 minutes.
- **Leads:** every DM is logged, and you can download the list as CSV.
- **Admin page:** create and edit automations in the browser, pick posts from your feed, and see live activity. It installs on your phone like an app.

## What you need

- An Instagram **Professional** account (Creator or Business).
- A free **Cloudflare** account.
- A free **Meta developer** app.
- Node.js 18+ on your computer (only to deploy).

## Setup (about 20 minutes, once)

### 1. Instagram
- Settings → Account type and tools → switch to **Professional** if you aren't already.
- Settings → Messages and story replies → Message controls → Connected tools → **Allow access to messages** = on.

### 2. Meta app
1. Go to https://developers.facebook.com/apps → **Create app**.
2. Use case: **Manage messaging & content on Instagram**. Type: Business.
3. In the app: **Instagram → API setup with Instagram business login**.
4. Copy the **Instagram app secret**. You'll need it in step 3.
5. Under "Generate access tokens", click **Add account**, log in with your Instagram, and copy the token. ZipReply refreshes it on its own every day, so it won't expire.

### 3. Deploy to Cloudflare
```bash
git clone https://github.com/<you>/zipreply && cd zipreply
npm install
npx wrangler login
npx wrangler d1 create zipreply          # copy the database_id it prints into wrangler.toml
npm run db:init                          # creates the tables
npx wrangler secret put ADMIN_PASSWORD   # the password for your admin page
npx wrangler secret put IG_APP_SECRET
npx wrangler secret put IG_ACCESS_TOKEN
npx wrangler secret put WEBHOOK_VERIFY_TOKEN   # any random string you make up
npm run deploy
```
Wrangler prints your URL, something like `https://zipreply.<you>.workers.dev`.

### 4. Connect the webhook
In the Meta app: **Instagram → API setup → Configure webhooks**:
- Callback URL: `https://YOUR-URL/webhook`
- Verify token: the same `WEBHOOK_VERIFY_TOKEN` you set above
- Click **Verify and save**, then subscribe to **comments**, **messages** and **messaging_postbacks**.

### 5. Make your first automation
Open `https://YOUR-URL/`, log in with your admin password, and create an automation: the keyword, the DM text, the button and its link. Then comment the keyword on your post **from a different account**. Your own comments are ignored.

## Things to know

- **Development mode vs Live:** while your Meta app is in Development mode, it only answers accounts that have a role on the app (add a test account under App roles → Testers). To answer everyone, switch the app to **Live**. That needs a privacy policy URL (there's a template in `privacy-policy.md`). Meta may also ask for App Review or Business Verification before it grants `instagram_business_manage_messages` and `instagram_business_manage_comments` for public use.
- **Instagram's own limits** apply to every tool, ManyChat included: one private DM per comment within 7 days of the comment, 24 hours to reply after someone DMs you, and an hourly cap on automated DMs (ZipReply stays under it and queues the rest).
- **Cloudflare free tier:** D1 has a daily read limit. If you ever hit it, ZipReply falls back to the rules in `emergency-rules.json`. Export your rules from the admin page into that file and redeploy if you want that safety net.
- **Secrets** live in Cloudflare (`wrangler secret put`), never in the repo. For local testing, copy `.dev.vars.example` to `.dev.vars`, which git ignores.

## Files

| File | What it is |
|---|---|
| `worker.js` | the whole bot: webhook, rules, DMs, queue, admin API |
| `admin.html`, `login.html` | the admin page |
| `schema.sql` | the D1 tables |
| `wrangler.toml` | Cloudflare config (put your D1 database id in it) |
| `emergency-rules.json` | optional fallback rules, empty by default |
| `privacy-policy.md` | a template for the privacy policy Meta asks for |

## Licence

MIT. Use it, change it, ship it. If it saves you a ManyChat subscription, a ⭐ helps other creators find it.
