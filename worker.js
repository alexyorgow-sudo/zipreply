// ZipReply: free Instagram comment-to-DM automation on Cloudflare Workers, storage in D1.
// Deploy: npx wrangler deploy   (setup steps in README.md)
import ADMIN_HTML from "./admin.html";
import LOGIN_HTML from "./login.html";
import ICON from "./brand/icon.png";
import ICON_512 from "./brand/icon-512.png";
import ICON_192 from "./brand/icon-192.png";
import ICON_180 from "./brand/icon-180.png";
// Optional copy of your automations, used ONLY while Cloudflare blocks database reads (free daily limit hit).
// Export your rules from the admin page into emergency-rules.json and redeploy to fill it.
import EMERGENCY_RULES from "./emergency-rules.json";
const isReadBlocked = (e) => /exceeded|row read limit|free tier|7500/i.test(String(e?.message || e));

const API = "https://graph.instagram.com/v23.0";
const SESSION_DAYS = 365;

// Lets phones install the admin page as an app.
const MANIFEST = JSON.stringify({
  name: "ZipReply",
  short_name: "ZipReply",
  description: "Instagram comment-to-DM automations",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#0c0c0d",
  theme_color: "#0c0c0d",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});
// Minimal service worker so Android offers "Install app". Data is live, so nothing is cached.
const SERVICE_WORKER = `self.addEventListener("install",()=>self.skipWaiting());
self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));
self.addEventListener("fetch",()=>{});`;
const STATIC = {
  "/icon.png": [ICON, "image/png"],
  "/icon-512.png": [ICON_512, "image/png"],
  "/icon-192.png": [ICON_192, "image/png"],
  "/icon-180.png": [ICON_180, "image/png"],
  "/apple-touch-icon.png": [ICON_180, "image/png"],
  "/manifest.webmanifest": [MANIFEST, "application/manifest+json"],
  "/sw.js": [SERVICE_WORKER, "text/javascript"],
};
const QUEUE_CRON = "*/5 * * * *"; // must match wrangler.toml
// Meta documents 750 private replies (comment DMs) per hour per account; stay a little under.
// Any other limit Instagram enforces is caught from its error and the DM is queued instead.
const DEFAULT_DM_HOURLY_LIMIT = 700;
const LEADS_HEADER = "time,username,user_id,automation,automation_id,source,post_id\n";

export default {
  async fetch(req, env, ctx) {
    const bot = new Bot(env);
    const url = new URL(req.url);

    // Meta webhook verification handshake
    if (req.method === "GET" && url.pathname === "/webhook") {
      const ok = url.searchParams.get("hub.mode") === "subscribe" && env.WEBHOOK_VERIFY_TOKEN && url.searchParams.get("hub.verify_token") === env.WEBHOOK_VERIFY_TOKEN;
      return ok ? new Response(url.searchParams.get("hub.challenge")) : new Response("forbidden", { status: 403 });
    }

    // Meta webhook events: answer at once, do the work in the background
    if (req.method === "POST" && url.pathname === "/webhook") {
      const raw = await req.arrayBuffer();
      if (!(await validSignature(env.IG_APP_SECRET, raw, req.headers.get("x-hub-signature-256")))) return new Response("bad signature", { status: 401 });
      let body;
      try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return new Response("EVENT_RECEIVED"); }
      ctx.waitUntil(bot.handle(body));
      return new Response("EVENT_RECEIVED");
    }

    if (url.pathname === "/health" && url.searchParams.get("check") === "1") {
      // Status only (no data): can the bot read its database, and does Instagram accept its token?
      const bot2 = new Bot(env);
      await bot2.allRules().catch(() => null);
      const ig = await bot2.ig("GET", "/me?fields=username").then(() => "instagram ok").catch((e) => `instagram error ${e.code || ""}`);
      return new Response(`${bot2.blocked ? "emergency mode (database reads blocked)" : "normal mode"} | ${ig}`);
    }
    if (url.pathname === "/health") return new Response("ok");
    if (STATIC[url.pathname]) {
      const [body, type] = STATIC[url.pathname];
      return new Response(body, { headers: { "Content-Type": type, "Cache-Control": url.pathname === "/sw.js" ? "no-cache" : "public, max-age=86400" } });
    }

    // Login screen (a real page instead of the browser's pop-up, so the installed app remembers you)
    if (url.pathname === "/login") {
      if (req.method === "POST") {
        const form = await req.formData().catch(() => null);
        const pass = String(form?.get("password") || "");
        if (env.ADMIN_PASSWORD && safeEqual(pass, env.ADMIN_PASSWORD)) {
          const exp = Date.now() + SESSION_DAYS * 864e5;
          const cookie = `zr_session=${exp}.${await hmacHex(env.ADMIN_PASSWORD, new TextEncoder().encode(`session:${exp}`))}`;
          return new Response(null, {
            status: 303,
            headers: { Location: "/", "Set-Cookie": `${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}` },
          });
        }
        await new Promise((r) => setTimeout(r, 800)); // slow down password guessing
        return html(LOGIN_HTML.replace("<!--ERROR-->", "Wrong password"), 401);
      }
      return html(LOGIN_HTML);
    }
    if (url.pathname === "/logout") {
      return new Response(null, { status: 303, headers: { Location: "/login", "Set-Cookie": "zr_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" } });
    }

    // Admin panel (password protected)
    if (url.pathname === "/" || url.pathname.startsWith("/api/")) {
      if (!(await authed(req, env.ADMIN_PASSWORD))) {
        if (url.pathname === "/") return new Response(null, { status: 303, headers: { Location: "/login" } });
        return new Response("login required", { status: 401 });
      }
      try {
        return await bot.admin(req, url);
      } catch (e) {
        return new Response(e.message, { status: 500 });
      }
    }
    return new Response("not found", { status: 404 });
  },

  // Daily: keep the Instagram token fresh and trim old data.
  async scheduled(event, env, ctx) {
    const bot = new Bot(env);
    ctx.waitUntil(event.cron === QUEUE_CRON ? bot.processQueue() : bot.daily());
  },
};

class Bot {
  constructor(env) {
    this.env = env;
    this.db = env.DB;
  }

  // ---- storage ----
  async kvGet(key, fallback = null) {
    let row;
    try {
      row = await this.db.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first();
    } catch (e) {
      if (!isReadBlocked(e)) throw e;
      this.blocked = true; // emergency mode: reads refused until Cloudflare's daily reset
      return key === "rules" ? structuredClone(EMERGENCY_RULES) : fallback;
    }
    return row ? JSON.parse(row.value) : fallback;
  }
  kvSet(key, value) {
    return this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, JSON.stringify(value)).run();
  }
  // Runs a write; in emergency mode a refused write is ignored instead of stopping the reply.
  async safe(p) {
    try { return await p; } catch (e) { if (!isReadBlocked(e)) throw e; this.blocked = true; }
  }
  async seenHas(key) {
    try {
      return !!(await this.db.prepare("SELECT 1 FROM seen WHERE key = ?").bind(key).first());
    } catch (e) {
      if (!isReadBlocked(e)) throw e;
      this.blocked = true;
      // Emergency: writes still work. Inserting tells us if the key existed (and marks it, which is what follows anyway).
      return !(await this.claim(key));
    }
  }
  // Returns true only for the first caller; a second copy of the same event gets false.
  async claim(key) {
    const r = await this.db.prepare("INSERT OR IGNORE INTO seen (key, ts) VALUES (?, ?)").bind(key, Date.now()).run();
    return (r.meta?.changes ?? 0) > 0;
  }
  async recentlySent(key, ms) {
    let row;
    try {
      row = await this.db.prepare("SELECT ts FROM seen WHERE key = ?").bind(key).first();
    } catch (e) {
      if (!isReadBlocked(e)) throw e;
      this.blocked = true;
      return !(await this.claim(`${key}:${Math.floor(Date.now() / ms)}`)); // emergency: one send per time slot
    }
    return !!row && Date.now() - row.ts < ms;
  }
  markSent(key) {
    return this.safe(this.db.prepare("INSERT OR REPLACE INTO seen (key, ts) VALUES (?, ?)").bind(key, Date.now()).run());
  }
  markSeen(key) {
    return this.safe(this.db.prepare("INSERT OR IGNORE INTO seen (key, ts) VALUES (?, ?)").bind(key, Date.now()).run());
  }
  async log(msg) {
    console.log(msg);
    try {
      await this.db.batch([
        this.db.prepare("INSERT INTO logs (ts, msg) VALUES (?, ?)").bind(new Date().toISOString(), msg),
        this.db.prepare("DELETE FROM logs WHERE id <= (SELECT MAX(id) FROM logs) - 500"),
      ]);
    } catch (e) {
      if (!isReadBlocked(e)) throw e;
      this.blocked = true;
      await this.safe(this.db.prepare("INSERT INTO logs (ts, msg) VALUES (?, ?)").bind(new Date().toISOString(), `[emergency] ${msg}`).run());
    }
  }
  async saveLead(username, userId, rule, source, postId = "") {
    try {
      return await this.saveLeadRows(username, userId, rule, source, postId);
    } catch (e) {
      if (!isReadBlocked(e)) throw e;
      this.blocked = true;
      // Emergency: keep the lead itself; the counts are rebuilt from the leads table every night.
      await this.safe(this.db.prepare("INSERT INTO leads (ts, username, user_id, automation, automation_id, source, post_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(new Date().toISOString(), username || "", userId || "", rule.name, rule.id, source, postId || "").run());
    }
  }
  async saveLeadRows(username, userId, rule, source, postId) {
    await this.ensureTables();
    // Per-automation counts live in their own tiny table, so the app never has to count every lead.
    return this.db.batch([
      this.db.prepare("INSERT INTO leads (ts, username, user_id, automation, automation_id, source, post_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(new Date().toISOString(), username || "", userId || "", rule.name, rule.id, source, postId || ""),
      this.db.prepare("INSERT INTO lead_counts (automation_id, n) VALUES (?, 1) ON CONFLICT(automation_id) DO UPDATE SET n = n + 1").bind(rule.id || ""),
    ]);
  }
  // Small helper tables (created on first use, so existing installs need no manual step).
  async ensureTables() {
    if (this._tablesReady) return;
    if (this.blocked) return; // emergency: the tables already exist
    await this.db.batch([
      this.db.prepare("CREATE TABLE IF NOT EXISTS dmlog (ts INTEGER NOT NULL)"),
      this.db.prepare("CREATE INDEX IF NOT EXISTS dmlog_ts ON dmlog(ts)"),
      this.db.prepare("CREATE TABLE IF NOT EXISTS lead_counts (automation_id TEXT PRIMARY KEY, n INTEGER NOT NULL)"),
    ]);
    this._tablesReady = true;
  }
  // Rebuild the per-automation counts from the leads table (once after install, then daily to stay exact).
  async reseedLeadCounts() {
    await this.ensureTables();
    await this.db.batch([
      this.db.prepare("DELETE FROM lead_counts"),
      this.db.prepare("INSERT INTO lead_counts (automation_id, n) SELECT COALESCE(automation_id, ''), COUNT(*) FROM leads GROUP BY automation_id"),
    ]);
    await this.kvSet("lead_counts_seeded", Date.now());
  }
  async allRules() {
    if (this._rules) return this._rules;
    const rules = await this.kvGet("rules", []);
    if (rules.some((r) => !r.id)) {
      rules.forEach((r) => (r.id ||= randomId()));
      await this.kvSet("rules", rules);
    }
    return (this._rules = rules);
  }

  // ---- Instagram API ----
  async token() {
    return (await this.kvGet("token")) || { access_token: this.env.IG_ACCESS_TOKEN || "", refreshed_at: 0 };
  }
  async ig(method, endpoint, body) {
    // Only comment DMs (private replies) have an hourly cap; follow-up DMs are limited per second, which we never reach.
    const isDM = method === "POST" && endpoint.startsWith("/me/messages") && !!body?.recipient?.comment_id;
    if (isDM && (await this.dmsLastHour()) >= this.dmLimit()) {
      const err = new Error(`hourly comment-DM limit reached (${this.dmLimit()}/hour)`);
      err.rateLimited = true;
      throw err;
    }
    const t = this._token || (this._token = (await this.token()).access_token);
    const url = `${API}${endpoint}${endpoint.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(t)}`;
    const res = await fetch(url, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.error) {
      const err = new Error(json.error?.message || `HTTP ${res.status}`);
      err.fromInstagram = !!json.error; // Instagram answered with a clear "no", so nothing was sent
      err.code = json.error?.code;
      err.rateLimited = isRateLimit(err);
      throw err;
    }
    if (isDM) await this.noteDM();
    return json;
  }

  // ---- hourly DM budget: never go over Instagram's automated-DM cap ----
  dmLimit() {
    return Number(this.env.DM_HOURLY_LIMIT) || DEFAULT_DM_HOURLY_LIMIT;
  }
  // Indexed table holding only the last hour of DMs: counting reads at most ~750 rows, never the whole history.
  async dmsLastHour() {
    try {
      await this.ensureTables();
      const r = await this.db.prepare("SELECT COUNT(*) AS n FROM dmlog WHERE ts > ?").bind(Date.now() - 3600e3).first();
      return r?.n || 0;
    } catch (e) {
      if (!isReadBlocked(e)) throw e;
      this.blocked = true;
      return 0; // emergency: can't count; Instagram's own limit errors still get queued
    }
  }
  async noteDM() {
    await this.safe(this.ensureTables());
    return this.safe(this.db.prepare("INSERT INTO dmlog (ts) VALUES (?)").bind(Date.now()).run());
  }
  async me() {
    if (this._me) return this._me;
    let me = await this.kvGet("me");
    if (!me) {
      const r = await this.ig("GET", "/me?fields=user_id,username");
      me = { id: this.env.IG_USER_ID || r.user_id, username: r.username };
      await this.safe(this.kvSet("me", me));
    }
    return (this._me = me);
  }

  async sendDM(recipient, rule, vars) {
    const message = buildMessage(rule, vars);
    try {
      await this.ig("POST", "/me/messages", { recipient, message });
    } catch (e) {
      if (!message.attachment || !e.fromInstagram || e.rateLimited) throw e; // on a rate limit a second try would fail too
      // Button template rejected: fall back to text with the link inline.
      await this.log(`button failed (${e.message}), sending as text`);
      await this.ig("POST", "/me/messages", { recipient, message: { text: `${message.attachment.payload.text}\n${rule.button.url}` } });
    }
  }
  // A block with a button, like the link message. The tap comes back as a postback carrying the automation id.
  // If Instagram rejects the block, fall back to a text message with a quick-reply button so nobody gets stuck.
  async sendButtonBlock(recipient, text, title, payload) {
    try {
      await this.ig("POST", "/me/messages", {
        recipient,
        message: { attachment: { type: "template", payload: { template_type: "button", text, buttons: [{ type: "postback", title: title.slice(0, 20), payload }] } } },
      });
    } catch (e) {
      // A network error means we don't know whether it arrived, so don't risk sending it twice.
      if (!e.fromInstagram || e.rateLimited) throw e;
      await this.log(`block button failed (${e.message}), sending quick reply instead`);
      await this.ig("POST", "/me/messages", { recipient, message: { text, quick_replies: [{ content_type: "text", title: title.slice(0, 20), payload }] } });
    }
  }
  sendOpener(recipient, rule, vars) {
    return this.sendButtonBlock(recipient, fill(rule.opener_text || "Hey {username}! Tap below and I'll send it over 👇", vars), rule.opener_button || "Send it", `HD:${rule.id}`);
  }
  sendGate(recipient, rule, vars) {
    return this.sendButtonBlock(recipient, fill(rule.not_following_text || "Follow me first, then tap below 🙏", vars), "I followed ✅", `HD:${rule.id}`);
  }

  async isFollower(userId) {
    try {
      const u = await this.ig("GET", `/${userId}?fields=is_user_follow_business`);
      return u.is_user_follow_business === true;
    } catch (e) {
      if (e.rateLimited) throw e; // retried later from the queue
      return true; // can't check: don't block the user
    }
  }

  // Most specific automation wins: chosen posts beat "all posts", keywords beat "any word".
  async findRule(source, text, mediaId) {
    const score = (r) => (r.post_ids?.length ? 2 : 0) + (r.match !== "any" ? 1 : 0);
    return (await this.allRules())
      .filter((r) => r.enabled !== false)
      .filter((r) => (source === "comment" ? r.on !== "dm" : r.on !== "comment" && r.match !== "any"))
      .filter((r) => source !== "comment" || !r.post_ids?.length || r.post_ids.includes(mediaId))
      .filter((r) => matches(r, text))
      .sort((a, b) => score(b) - score(a))[0];
  }

  // ---- webhook events ----
  async handle(body) {
    for (const entry of body.entry || []) {
      for (const ch of entry.changes || []) if (ch.field === "comments" || ch.field === "live_comments") await this.onComment(ch.value);
      for (const m of entry.messaging || []) await this.onMessage(m);
    }
  }

  async onComment(c, retry = false) {
    if (!c?.id) return;
    if (!retry && !(await this.claim(c.id))) return; // Instagram sometimes delivers the same comment twice
    const me = await this.me().catch(() => ({}));
    // Our own replies come back as comments too; the id in webhooks can differ from /me, so check the name as well.
    if ((c.from?.id && c.from.id === me.id) || (me.username && c.from?.username === me.username)) return;
    if (this.blocked && !me.username) return; // emergency: never act without knowing which comments are our own
    const who = `@${c.from?.username || c.from?.id || "someone"}`;
    if (c.media?.id) await this.rememberMedia(c.media.id);
    const rule = await this.findRule("comment", c.text, c.media?.id);
    if (!rule) return this.log(`comment ${who} "${short(c.text)}" on post ${c.media?.id}: no automation for this post/word`);
    await this.markSeen(c.id);
    const vars = { username: c.from?.username || "", name: c.from?.username || "" };
    // One DM per person per automation, so commenting twice doesn't spam them.
    const personKey = `${rule.id}:${c.from?.id}`;
    if (rule.once_per_user !== false && c.from?.id && (await this.seenHas(personKey))) {
      // No second DM, but still answer the comment publicly: they may have deleted the first one (and our reply with it).
      if (rule.comment_reply?.length) {
        try {
          await this.ig("POST", `/${c.id}/replies`, { message: fill("Already in your DMs {username} 👀", vars) });
        } catch (e) {
          await this.log(`ERROR public reply to ${who}: ${e.message}`);
        }
      }
      return this.log(`skip ${who}: already got "${rule.name}" (public reply only)`);
    }
    try {
      // Private reply: a DM sent "in reply" to the comment (allowed once per comment, within 7 days).
      if (rule.require_follow) {
        // Can't check follow status before they message us, so ask them to tap a button.
        // The tap comes back as a DM carrying the automation id, and onMessage does the follow check.
        await this.sendOpener({ comment_id: c.id }, rule, vars);
      } else {
        await this.sendDM({ comment_id: c.id }, rule, vars);
      }
    } catch (e) {
      if (e.rateLimited) {
        await this.enqueue("comment", c);
        return this.log(`rate limit: DM to ${who} queued (${e.message}). It goes out automatically in a few minutes.`);
      }
      // Instagram allows one private reply per comment. If another app (e.g. ManyChat) used it first,
      // remember the person: as soon as they message us (even tapping the other app's button), we can DM them normally.
      await this.setPending(c.from, rule);
      return this.log(`DM to ${who} refused by Instagram (${e.message}). Will send "${rule.name}" as soon as they message you.`);
    }
    if (c.from?.id) await this.markSeen(personKey);
    await this.log(`comment DM -> ${who} (rule "${rule.name}")`);
    await this.saveLead(vars.username, c.from?.id, rule, "comment", c.media?.id);
    if (rule.comment_reply?.length) {
      try {
        await this.ig("POST", `/${c.id}/replies`, { message: fill(pick(rule.comment_reply), vars) });
      } catch (e) {
        await this.log(`ERROR public reply to ${who}: ${e.message}`);
      }
    }
  }

  // ---- queue: DMs held back by rate limits, retried every 5 minutes inside Instagram's windows ----
  async ensureQueue() {
    if (this._queueReady) return;
    if (this.blocked) return; // emergency: the table already exists
    await this.db.prepare("CREATE TABLE IF NOT EXISTS queue (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, data TEXT NOT NULL, created INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL)").run();
    this._queueReady = true;
  }
  async enqueue(kind, data) {
    await this.ensureQueue();
    const attempts = (this._retry?.attempts ?? -1) + 1;
    const created = this._retry?.created ?? Date.now();
    const due = Date.now() + Math.min(60, 5 * 2 ** attempts) * 60e3; // 5, 10, 20, 40, 60 min…
    this._rateLimitedNow = true;
    await this.safe(this.db.prepare("INSERT INTO queue (kind, data, created, attempts, due) VALUES (?, ?, ?, ?, ?)").bind(kind, JSON.stringify(data), created, attempts, due).run());
  }
  async queueSize() {
    await this.ensureQueue();
    return (await this.db.prepare("SELECT COUNT(*) AS n FROM queue").first())?.n || 0;
  }
  async processQueue() {
    await this.ensureQueue();
    await this.ensureTables();
    await this.db.prepare("DELETE FROM dmlog WHERE ts < ?").bind(Date.now() - 3600e3).run(); // keep only the last hour
    const rows = (await this.db.prepare("SELECT * FROM queue WHERE due <= ? ORDER BY id LIMIT 8").bind(Date.now()).all()).results;
    if (!rows.length) return; // nothing waiting (the usual case): stop here
    if ((await this.dmsLastHour()) >= this.dmLimit()) return; // still at the comment-DM cap; try next run
    for (const row of rows) {
      await this.db.prepare("DELETE FROM queue WHERE id = ?").bind(row.id).run();
      const age = Date.now() - row.created;
      // Instagram's windows: 7 days to answer a comment, 24 hours after someone messages you.
      const maxAge = row.kind === "comment" ? 6.9 * 864e5 : 23.5 * 3600e3;
      if (age > maxAge || row.attempts >= 12) {
        await this.log(`queue: dropped a ${row.kind} after ${row.attempts} tries (Instagram's reply window closed)`);
        continue;
      }
      this._retry = { attempts: row.attempts, created: row.created };
      this._rateLimitedNow = false;
      const data = JSON.parse(row.data);
      if (row.kind === "comment") await this.onComment(data, true);
      else await this.onMessage(data.m, true, data.rule);
      this._retry = null;
      if (this._rateLimitedNow) break; // still limited: leave the rest for the next run
    }
  }

  // Posts that got comments (ads included), so the post picker can list them.
  async rememberMedia(id) {
    const list = await this.kvGet("extra_media", []);
    if (this.blocked) return; // emergency: couldn't read the list, so don't overwrite it
    if (list.includes(id)) return;
    list.unshift(id);
    await this.kvSet("extra_media", list.slice(0, 30));
  }

  // People whose comment DM was refused, waiting for their next message (kept 7 days).
  async setPending(from, rule) {
    const v = { rule: rule.id, ts: Date.now() };
    if (from?.id) await this.safe(this.kvSet(`pending:${from.id}`, v));
    if (from?.username) await this.safe(this.kvSet(`pending:@${from.username.toLowerCase()}`, v));
  }
  async takePending(senderId, username) {
    const keys = [`pending:${senderId}`, username && `pending:@${username.toLowerCase()}`].filter(Boolean);
    for (const k of keys) {
      const v = await this.kvGet(k);
      if (!v) continue;
      await this.db.batch(keys.map((key) => this.db.prepare("DELETE FROM kv WHERE key = ?").bind(key)));
      if (Date.now() - v.ts > 7 * 864e5) return null;
      return (await this.allRules()).find((r) => r.id === v.rule && r.enabled !== false) || null;
    }
    return null;
  }

  async onMessage(m, retry = false, forcedRuleId = "") {
    // A tap on a block button arrives as a "postback"; treat it like a message carrying the button's payload.
    if (!m?.message && m?.postback) {
      m = { ...m, message: { mid: m.postback.mid, text: m.postback.title || "", quick_reply: { payload: m.postback.payload || "" } } };
    }
    if (!m?.message || m.message.is_echo || m.message.is_deleted) return;
    const mid = m.message.mid;
    // Instagram sometimes delivers the same message/tap twice; only the first copy is handled.
    const eventKey = mid || `ev:${m.sender?.id}:${m.message.quick_reply?.payload || m.message.text || ""}:${m.timestamp || ""}`;
    if (!retry && !(await this.claim(eventKey))) return;
    const senderId = m.sender?.id;
    const me = await this.me().catch(() => ({}));
    if (!senderId || senderId === me.id) return;
    let username = "";
    const getUsername = async () => {
      if (!username) try { username = (await this.ig("GET", `/${senderId}?fields=username`)).username || ""; } catch {}
      return username;
    };
    // Button taps from our own messages carry "HD:<automation id>" in their payload.
    const payload = m.message.quick_reply?.payload || "";
    let rule = null, source = "dm";
    if (forcedRuleId) {
      rule = (await this.allRules()).find((r) => r.id === forcedRuleId && r.enabled !== false);
      source = payload.startsWith("HD:") ? "button" : "rescued";
    }
    if (!rule && payload.startsWith("HD:")) {
      rule = (await this.allRules()).find((r) => r.id === payload.slice(3) && r.enabled !== false);
      source = "button";
    }
    if (!rule) {
      // Someone whose comment DM was blocked by another app has now messaged us: finish their flow.
      rule = (await this.takePending(senderId)) || (await this.takePending(senderId, await getUsername()));
      if (rule) source = "rescued";
    }
    if (!rule) rule = await this.findRule("dm", m.message.text || "");
    if (!rule) return this.log(`DM from @${await getUsername() || senderId} "${short(m.message.text)}": no automation`);
    if (mid) await this.markSeen(mid);
    try {
      await getUsername();
      const vars = { username, name: username };
      if (rule.require_follow && !(await this.isFollower(senderId))) {
        await this.sendGate({ id: senderId }, rule, vars);
        return this.log(`DM gate: @${username} not following (rule "${rule.name}")`);
      }
      const sentKey = `sent:${rule.id}:${senderId}`;
      if (source === "button" && (await this.recentlySent(sentKey, 120e3))) {
        return this.log(`skip @${username}: tapped again, link already sent`);
      }
      await this.sendDM({ id: senderId }, rule, vars);
      await this.markSent(sentKey);
      await this.markSeen(`${rule.id}:${senderId}`);
      await this.log(`DM ${source === "rescued" ? "sent after blocked comment DM" : "reply"} -> @${username} (rule "${rule.name}")`);
      await this.saveLead(username, senderId, rule, source);
    } catch (e) {
      if (e.rateLimited) {
        await this.enqueue("message", { m, rule: rule.id });
        return this.log(`rate limit: reply to @${username || senderId} queued (${e.message}). It goes out automatically in a few minutes.`);
      }
      await this.log(`ERROR message from @${username || senderId}: ${e.message}`);
    }
  }

  // ---- backfill: run an automation for people who commented before it existed (or were blocked) ----
  // Works in small batches because Workers allow ~50 outgoing requests per call; call again until remaining = 0.
  async backfill(ruleId, dryRun, batch, since = "", onlyUnreplied = false, until = "") {
    const rule = (await this.allRules()).find((r) => r.id === ruleId);
    if (!rule) return { error: "automation not found" };
    if (!rule.post_ids?.length) return { error: "backfill needs an automation with specific posts" };
    const me = await this.me();
    const people = new Map(); // one entry per person: their latest matching comment
    for (const postId of rule.post_ids) {
      let next = `/${postId}/comments?fields=id,text,timestamp,from,username,replies{id}&limit=50`;
      for (let page = 0; next && page < 4; page++) {
        let r;
        try {
          r = await this.ig("GET", next);
        } catch (e) {
          if (e.rateLimited) throw e;
          await this.log(`backfill: skipped post ${postId} (${e.message})`); // deleted post / trial version
          break;
        }
        for (const c of r.data || []) {
          const user = c.from?.username || c.username;
          const id = c.from?.id;
          if (!id || user === me.username || !matches(rule, c.text)) continue;
          if (since && c.timestamp < since) continue;
          if (until && c.timestamp > until) continue;
          if (onlyUnreplied && (c.replies?.data || []).length) continue;
          const prev = people.get(id);
          if (!prev || prev.timestamp < c.timestamp) people.set(id, { ...c, user, postId });
        }
        next = r.paging?.next ? r.paging.next.replace(/^https:\/\/graph\.instagram\.com\/v[\d.]+/, "").replace(/([?&])access_token=[^&]*&?/, "$1") : null;
      }
    }
    const results = [];
    let processed = 0, remaining = 0;
    for (const [id, c] of people) {
      // Instagram does not say who wrote a reply, so any existing reply counts as already answered.
      const hasOurReply = (c.replies?.data || []).length > 0;
      const base = { user: c.user, comment: short(c.text), at: c.timestamp, hasOurReply };
      if (this.blocked) {
        // Emergency: "already done?" checks mark the person as they look, so only look right before sending.
        if (dryRun) { results.push({ ...base, status: "will try" }); continue; }
        if (processed >= batch) { remaining++; continue; }
        if (!(await this.claim(`backfill:${rule.id}:${id}`))) { results.push({ ...base, status: "done in an earlier batch" }); continue; }
        if (!(await this.claim(`${rule.id}:${id}`))) { results.push({ ...base, status: "already got it from ZipReply" }); continue; }
        processed++;
        results.push({ ...base, status: await this.backfillOne(rule, id, c, hasOurReply) });
        continue;
      }
      if (await this.seenHas(`${rule.id}:${id}`)) { results.push({ ...base, status: "already got it from ZipReply" }); continue; }
      if (await this.seenHas(`backfill:${rule.id}:${id}`)) { results.push({ ...base, status: "done in an earlier batch" }); continue; }
      if (dryRun) { results.push({ ...base, status: "will try" }); continue; }
      if (processed >= batch) { remaining++; continue; }
      processed++;
      results.push({ ...base, status: await this.backfillOne(rule, id, c, hasOurReply) });
      await this.markSeen(`backfill:${rule.id}:${id}`);
    }
    return { automation: rule.name, people: people.size, dryRun, processed, remaining, results };
  }

  async backfillOne(rule, id, c, hasOurReply) {
    const vars = { username: c.user || "", name: c.user || "" };
    let status;
    try {
      // 1) The comment's one private reply, if nobody used it yet
      if (rule.require_follow) {
        await this.sendOpener({ comment_id: c.id }, rule, vars);
      } else {
        await this.sendDM({ comment_id: c.id }, rule, vars);
      }
      await this.markSeen(`${rule.id}:${id}`);
      await this.saveLead(c.user, id, rule, "backfill", c.postId);
      status = "sent (comment DM)";
    } catch (e) {
      // 2) Another app used it. A normal DM is allowed only if they messaged us in the last 24 hours.
      if (await this.messagedWithin24h(id)) {
        try {
          if (rule.require_follow && !(await this.isFollower(id))) {
            await this.sendGate({ id }, rule, vars);
            status = "sent follow-first message (normal DM)";
          } else {
            await this.sendDM({ id }, rule, vars);
            await this.markSeen(`${rule.id}:${id}`);
            await this.saveLead(c.user, id, rule, "backfill", c.postId);
            status = "sent the link (normal DM)";
          }
        } catch (e2) {
          status = `failed: ${e2.message}`;
        }
      } else {
        await this.setPending({ id, username: c.user }, rule);
        status = "blocked (another app DMed them first) - queued for when they message you";
      }
    }
    if (!hasOurReply && rule.comment_reply?.length) {
      try {
        await this.ig("POST", `/${c.id}/replies`, { message: fill(pick(rule.comment_reply), vars) });
        status += " + public reply";
      } catch (e) {
        status += ` (public reply failed: ${e.message})`;
      }
    }
    await this.log(`backfill @${c.user}: ${status}`);
    return status;
  }

  async messagedWithin24h(userId) {
    try {
      const r = await this.ig("GET", `/me/conversations?platform=instagram&user_id=${userId}&fields=messages.limit(10){from,created_time}`);
      const msgs = r.data?.[0]?.messages?.data || [];
      return msgs.some((m) => m.from?.id === userId && Date.now() - Date.parse(m.created_time) < 23.5 * 3600e3);
    } catch {
      return false;
    }
  }

  // ---- daily maintenance ----
  async daily() {
    const t = await this.token();
    if (t.access_token && (Date.now() - (t.refreshed_at || 0)) / 864e5 >= 20) {
      try {
        const res = await fetch(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(t.access_token)}`);
        const json = await res.json();
        if (!json.access_token) throw new Error(json.error?.message || "no token returned");
        await this.kvSet("token", { access_token: json.access_token, refreshed_at: Date.now() });
        await this.log("access token refreshed");
      } catch (e) {
        await this.log(`ERROR token refresh: ${e.message}`);
      }
    }
    // Comment/message ids older than 30 days can't come back; keep the once-per-person keys.
    await this.db.prepare("DELETE FROM seen WHERE ts < ? AND key NOT LIKE '%:%'").bind(Date.now() - 30 * 864e5).run();
    await this.db.prepare("DELETE FROM kv WHERE key LIKE 'pending:%' AND json_extract(value, '$.ts') < ?").bind(Date.now() - 7 * 864e5).run();
    await this.db.prepare("DELETE FROM seen WHERE key LIKE 'dm:%'").run(); // old DM counter rows (now in dmlog)
    try { await this.reseedLeadCounts(); } catch (e) { await this.log(`ERROR lead count rebuild: ${e.message}`); }
  }

  // ---- admin API ----
  async admin(req, url) {
    const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
    if (url.pathname === "/") return new Response(ADMIN_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });

    if (url.pathname === "/api/rules" && req.method === "GET") return json({ rules: await this.allRules() });
    if (url.pathname === "/api/rules" && req.method === "PUT") {
      let parsed;
      try { parsed = JSON.parse(await req.text()); } catch { return new Response("invalid JSON", { status: 400 }); }
      if (!Array.isArray(parsed.rules)) return new Response("rules must be an array", { status: 400 });
      await this.kvSet("rules", parsed.rules);
      await this.log(`rules saved (${parsed.rules.length})`);
      return new Response("saved");
    }

    // Send an automation to people who already commented (POST {rule_id, dry_run, batch})
    if (url.pathname === "/api/backfill" && req.method === "POST") {
      const opts = await req.json().catch(() => ({}));
      return json(await this.backfill(opts.rule_id, opts.dry_run !== false, Math.min(Number(opts.batch) || 8, 10), opts.since || "", !!opts.only_unreplied, opts.until || ""));
    }

    // Name + profile picture, so the preview looks like a chat with you
    if (url.pathname === "/api/profile") {
      try {
        const cached = await this.kvGet("profile_cache");
        if (cached && Date.now() - cached.ts < 3600e3) return json(cached.data);
        const p = await this.ig("GET", "/me?fields=username,profile_picture_url");
        const data = { username: p.username, picture: p.profile_picture_url || "" };
        await this.kvSet("profile_cache", { ts: Date.now(), data });
        return json(data);
      } catch (e) {
        return new Response(e.message, { status: 502 });
      }
    }

    if (url.pathname === "/api/media") {
      try {
        const cached = await this.kvGet("media_cache");
        if (cached && Date.now() - cached.ts < 600e3 && url.searchParams.get("fresh") !== "1") return json(cached.data);
        const fields = "id,caption,media_type,media_product_type,thumbnail_url,media_url,permalink,timestamp,comments_count";
        const r = await this.ig("GET", `/me/media?fields=${fields}&limit=50`);
        const list = r.data || [];
        // Ads aren't in /me/media. Add every post that got comments or is used by an automation, so they can be picked.
        const known = new Set(list.map((m) => m.id));
        const extra = new Set([...(await this.kvGet("extra_media", [])), ...(await this.allRules()).flatMap((x) => x.post_ids || [])]);
        const missing = [...extra].filter((id) => !known.has(id)).slice(0, 12);
        const found = await Promise.all(missing.map((id) => this.ig("GET", `/${id}?fields=${fields}`).catch(() => null)));
        const ads = found.filter(Boolean).sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""));
        const data = [...ads, ...list];
        await this.kvSet("media_cache", { ts: Date.now(), data });
        return json(data);
      } catch (e) {
        return new Response(e.message, { status: 502 });
      }
    }

    if (url.pathname === "/api/activity") {
      await this.ensureTables();
      if (!(await this.kvGet("lead_counts_seeded"))) await this.reseedLeadCounts(); // one time after install
      const [logs, per, me] = await Promise.all([
        this.db.prepare("SELECT ts, msg FROM logs ORDER BY id DESC LIMIT 100").all(),
        this.db.prepare("SELECT automation_id AS id, n FROM lead_counts").all(),
        this.me().catch(() => null),
      ]);
      const sent = Object.fromEntries(per.results.map((r) => [r.id, r.n]));
      const leads = per.results.reduce((sum, r) => sum + r.n, 0);
      const [queued, lastHour] = await Promise.all([this.queueSize(), this.dmsLastHour()]);
      return json({ lines: logs.results.map((l) => `${l.ts} ${l.msg}`), leads, sent, connected: !!me, queued, lastHour, limit: this.dmLimit() });
    }

    if (url.pathname === "/api/leads.csv") {
      const rows = (await this.db.prepare("SELECT ts, username, user_id, automation, automation_id, source, post_id FROM leads ORDER BY id").all()).results;
      const esc = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
      const csv = LEADS_HEADER + rows.map((r) => Object.values(r).map(esc).join(",")).join("\n") + (rows.length ? "\n" : "");
      return new Response(csv, { headers: { "Content-Type": "text/csv", "Content-Disposition": "attachment; filename=leads.csv" } });
    }
    return new Response("not found", { status: 404 });
  }
}

// ---- helpers ----
function matches(rule, text) {
  const t = (text || "").toLowerCase().trim();
  if (rule.match === "any") return t.length > 0;
  return (rule.keywords || []).some((k) => {
    const kw = k.toLowerCase().trim();
    if (!kw) return false;
    const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return rule.match === "exact" ? t === kw : new RegExp(`(^|[^\\p{L}\\p{N}])${esc}([^\\p{L}\\p{N}]|$)`, "u").test(t);
  });
}
// Instagram/Meta rate-limit error codes (app, user, page and messaging limits)
const isRateLimit = (e) => [4, 17, 32, 613, 80002, 80006].includes(Number(e.code)) || /rate limit|too many|limit reached|try again later/i.test(e.message || "");
const short = (s) => String(s || "").replace(/s+/g, " ").slice(0, 40);
function pick(v) {
  return Array.isArray(v) ? v[Math.floor(Math.random() * v.length)] : v;
}
const fill = (s, vars) => String(s || "").replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
const randomId = () => [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");

// Build the DM: plain text, or text + a link button.
function buildMessage(rule, vars) {
  const text = fill(pick(rule.dm), vars);
  if (rule.button?.url && rule.button?.title) {
    return {
      attachment: {
        type: "template",
        payload: {
          template_type: "button",
          text,
          buttons: [{ type: "web_url", url: fill(rule.button.url, vars), title: rule.button.title.slice(0, 20) }],
        },
      },
    };
  }
  return { text: rule.button?.url ? `${text}\n${rule.button.url}` : text };
}

async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, data);
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}
async function validSignature(secret, raw, header) {
  if (!secret) return true;
  if (!header?.startsWith("sha256=")) return false;
  return safeEqual("sha256=" + (await hmacHex(secret, raw)), header);
}
const html = (body, status = 200) => new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });

async function authed(req, password) {
  if (!password) return false;
  // Session cookie from the login screen
  const m = (req.headers.get("cookie") || "").match(/(?:^|;\s*)zr_session=(\d+)\.([0-9a-f]{64})/);
  if (m && Number(m[1]) > Date.now()) {
    const expected = await hmacHex(password, new TextEncoder().encode(`session:${m[1]}`));
    if (safeEqual(m[2], expected)) return true;
  }
  // Basic auth still works (old bookmarks, scripts)
  const [, b64] = (req.headers.get("authorization") || "").split(" ");
  let decoded = "";
  try { decoded = atob(b64 || ""); } catch {}
  // atob gives Latin-1; turn it back into UTF-8 so non-ASCII passwords work
  const pass = new TextDecoder().decode(Uint8Array.from(decoded, (c) => c.charCodeAt(0))).split(":").slice(1).join(":");
  return safeEqual(pass, password);
}
