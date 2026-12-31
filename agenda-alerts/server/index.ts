// Edge Function "agenda-push": stores reminders of the Agenda file and sends them as Web Push.
// The names in the reminders are encrypted. Only the Agenda file and the receiver page have the key.
// Deploy with verify_jwt = false. The function does its own checks:
// clients prove ownership with a random 192-bit key, and cron uses x-cron-secret.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as webpush from "jsr:@negrel/webpush@^0.3.0";
import { createClient } from "jsr:@supabase/supabase-js@2";

const URL_ = Deno.env.get("SUPABASE_URL")!;
// New projects have SUPABASE_SECRET_KEYS. Old projects have only SUPABASE_SERVICE_ROLE_KEY.
const SECRET = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const db = createClient(URL_, SECRET, { auth: { persistSession: false } });
const MAX_CHANNELS = 500, MAX_DEVICES = 5, MAX_ITEMS = 300, MAX_BODY = 1_500_000;
const CORS = {
  "Access-Control-Allow-Origin": "*", // the Agenda file has the origin "null"
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
class Bad extends Error { constructor(m: string, public status = 400) { super(m); } }
const must = <T extends { error: any }>(r: T): T => { if (r.error) throw r.error; return r; };

let cfg: Record<string, string> | null = null, server: any = null;
async function readConfig() {
  return Object.fromEntries(must(await db.from("app_config").select("key,value")).data!.map((r: any) => [r.key, r.value])) as Record<string, string>;
}
async function config() {
  if (cfg) return cfg;
  let c = await readConfig();
  // First call in a new project: make the push keys and store the address for the cron job.
  const add: { key: string; value: string }[] = [];
  if (!c.vapid_keys) add.push({ key: "vapid_keys", value: JSON.stringify(await webpush.exportVapidKeys(await webpush.generateVapidKeys({ extractable: true }))) });
  if (!c.vapid_subject) add.push({ key: "vapid_subject", value: URL_ });
  if (!c.agenda_push_url) add.push({ key: "agenda_push_url", value: URL_ + "/functions/v1/agenda-push" });
  if (add.length) {
    must(await db.from("app_config").upsert(add, { onConflict: "key", ignoreDuplicates: true }));
    c = await readConfig(); // another call can be first: use the stored keys
  }
  return cfg = c;
}
// The public push key, in the format that browsers use.
async function publicKey() {
  const { x, y } = JSON.parse((await config()).vapid_keys).publicKey;
  const bin = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return btoa("\x04" + bin(x) + bin(y)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function appServer() {
  if (!server) {
    const c = await config();
    const vapidKeys = await webpush.importVapidKeys(JSON.parse(c.vapid_keys), { extractable: false });
    server = await webpush.ApplicationServer.new({ contactInformation: c.vapid_subject, vapidKeys });
  }
  return server;
}
const sha = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

// Send only to real push services, so that nobody can point this server at other addresses.
function goodEndpoint(u: unknown) {
  if (typeof u !== "string" || u.length > 1000) return false;
  try {
    const { protocol, hostname: h, port } = new URL(u);
    return protocol === "https:" && !port && (h === "fcm.googleapis.com" || h === "web.push.apple.com" ||
      h.endsWith(".push.apple.com") || h.endsWith(".push.services.mozilla.com") || h.endsWith(".notify.windows.com"));
  } catch { return false; }
}
const b64 = (s: unknown, max: number) => typeof s === "string" && s.length <= max && /^[\w-]+=*$/.test(s);

// Accept only encrypted text: "iv.ciphertext".
const sealed = (s: unknown): s is string => typeof s === "string" && s.length <= 2500 && /^[\w-]{16}\.[\w-]{300,}$/.test(s);

async function devices(hash: string) {
  return must(await db.from("agenda_devices").select("*").eq("key_hash", hash)).data!;
}
async function send(hash: string, msg: { data: string; tag: string }) {
  const app = await appServer();
  let sent = 0, retry = false;
  for (const d of await devices(hash)) {
    try {
      const s = await app.subscribe({ endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } });
      // The topic replaces an older copy that waits for an offline device. Thus repeats do not collect.
      await s.pushTextMessage(JSON.stringify(msg), { urgency: "high", ttl: 21600, topic: msg.tag.slice(0, 32) });
      sent++;
      await db.from("agenda_devices").update({ sent_at: new Date().toISOString() }).eq("id", d.id);
    } catch (e: any) {
      const status = e?.response?.status;
      if (status === 404 || status === 410) await db.from("agenda_devices").delete().eq("id", d.id);
      else { retry = true; console.error("push error", status, e?.message ?? e); }
    }
  }
  return { sent, retry };
}
async function sendDue() {
  const due = must(await db.rpc("agenda_claim")).data ?? [];
  let sent = 0;
  for (const r of due) {
    let res = { sent: 0, retry: true };
    try { res = await send(r.key_hash, { data: r.data, tag: r.id }); } catch (e: any) { console.error("send error", e?.message ?? e); }
    sent += res.sent;
    // No device got it because of a temporary error: release it for the next minute.
    if (!res.sent && res.retry) await db.from("agenda_reminders").update({ sends: r.sends - 1, attempts: r.attempts + 1, fire_at: new Date().toISOString() }).eq("key_hash", r.key_hash).eq("id", r.id);
  }
  return { due: due.length, sent };
}

async function subscribe(hash: string, b: any) {
  const s = b.subscription;
  if (!goodEndpoint(s?.endpoint) || !b64(s?.keys?.p256dh, 200) || !b64(s?.keys?.auth, 100)) throw new Bad("The subscription is not correct.");
  const have = must(await db.from("agenda_channels").select("key_hash").eq("key_hash", hash)).data!;
  if (!have.length) {
    const { count } = must(await db.from("agenda_channels").select("*", { count: "exact", head: true }));
    if ((count ?? 0) >= MAX_CHANNELS) throw new Bad("The server is full.", 503);
    must(await db.from("agenda_channels").upsert({ key_hash: hash }));
  }
  if (typeof b.old === "string") await db.from("agenda_devices").delete().eq("key_hash", hash).eq("endpoint", b.old);
  const list = await devices(hash), known = list.find((d: any) => d.endpoint === s.endpoint);
  if (!known && list.length >= MAX_DEVICES) throw new Bad("The maximum is " + MAX_DEVICES + " devices.");
  must(await db.from("agenda_devices").upsert(
    { key_hash: hash, endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth, here: b.here === true || known?.here === true, created_at: new Date().toISOString() },
    { onConflict: "key_hash,endpoint" }));
}
const goodId = (s: unknown): s is string => typeof s === "string" && /^[\w-]{1,64}$/.test(s);
function cleanItems(a: unknown) {
  if (!Array.isArray(a) || a.length > MAX_ITEMS) throw new Bad("The reminder list is not correct.");
  const seen = new Set<string>(), now = Date.now();
  return a.filter((i: any) => {
    const t = Date.parse(i?.at);
    if (!goodId(i?.id) || !sealed(i.data) || !(t > now - 6e4) || t > now + 100 * 864e5 || seen.has(i.id)) return false;
    seen.add(i.id); return true;
  }).map((i: any) => ({ id: i.id, at: new Date(i.at).toISOString(), data: i.data, repeat: Number.isInteger(i.repeat) ? i.repeat : 0 }));
}

// What the Agenda file needs to know: is the browser connected, and did the person answer?
async function state(hash: string) {
  const now = Date.now(), t = (s: string | null) => s ? Date.parse(s) : 0, ago = (n: number) => n ? Math.max(0, now - n) : null;
  const list = await devices(hash);
  const here = list.filter((d: any) => d.here).sort((a: any, b: any) => Math.max(t(b.received_at), t(b.created_at)) - Math.max(t(a.received_at), t(a.created_at)))[0];
  const rows = must(await db.from("agenda_reminders").select("id,fire_at,sends,received_at,acked_at").eq("key_hash", hash)
    .gt("sent_at", new Date(now - 6 * 36e5).toISOString()).order("sent_at", { ascending: false }).limit(50)).data!;
  return {
    devices: list.length, here: !!here, newAgo: ago(t(here?.created_at)), sentAgo: ago(t(here?.sent_at)), receivedAgo: ago(t(here?.received_at)),
    recent: rows.map((r: any) => ({ id: r.id, received: !!r.received_at, done: !!r.acked_at, again: r.sends ? 0 : Math.max(0, t(r.fire_at) - now) })),
  };
}
// received: the device showed it. done: the person answered. snooze: send it again in 10 minutes.
async function answer(hash: string, b: any) {
  if (!goodId(b.id)) throw new Bad("The id is not correct.");
  const at = new Date().toISOString(), row = (v: any) => db.from("agenda_reminders").update(v).eq("key_hash", hash).eq("id", b.id).not("sent_at", "is", null);
  if (b.state === "received") {
    if (typeof b.endpoint === "string") must(await db.from("agenda_devices").update({ received_at: at }).eq("key_hash", hash).eq("endpoint", b.endpoint));
    must(await row({ received_at: at }));
  } else if (b.state === "done") must(await row({ acked_at: at }));
  else if (b.state === "snooze") must(await row({ acked_at: null, received_at: null, sends: 0, attempts: 0, fire_at: new Date(Date.now() + 57e4).toISOString() }));
  else throw new Bad("The state is not known.");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (req.method !== "POST") throw new Bad("Use POST.", 405);
    const text = await req.text();
    if (text.length > MAX_BODY) throw new Bad("The request is too large.", 413);
    let b: any; try { b = JSON.parse(text); } catch { throw new Bad("The request is not JSON."); }
    if (b?.action === "due") {
      const secret = (await config()).cron_secret;
      if (!secret || req.headers.get("x-cron-secret") !== secret) throw new Bad("Not permitted.", 401);
      return json(await sendDue());
    }
    if (b?.action === "setup") return json({ publicKey: await publicKey() });
    if (typeof b?.key !== "string" || !/^[0-9a-f]{48}$/.test(b.key)) throw new Bad("The key is not correct.", 401);
    const hash = await sha(b.key);
    switch (b.action) {
      case "status": return json(await state(hash));
      case "ack": await answer(hash, b); return json({ ok: true });
      case "subscribe": await subscribe(hash, b); return json(await state(hash));
      case "sync": {
        const keep = Array.isArray(b.keep) ? b.keep.filter(goodId).slice(0, 500) : null;
        must(await db.rpc("agenda_sync", { p_hash: hash, p_items: cleanItems(b.items), p_keep: keep }));
        return json(await state(hash));
      }
      case "remove": must(await db.from("agenda_channels").delete().eq("key_hash", hash)); return json({ ok: true });
      case "test": {
        if (!sealed(b.data)) throw new Bad("The test is not encrypted.");
        const ok = must(await db.from("agenda_channels").update({ last_test_at: new Date().toISOString() }).eq("key_hash", hash)
          .or("last_test_at.is.null,last_test_at.lt." + new Date(Date.now() - 1e4).toISOString()).select("key_hash")).data!;
        if (!ok.length) throw new Bad("Wait 10 seconds and try again.", 429);
        return json({ sent: (await send(hash, { data: b.data, tag: "test" })).sent });
      }
      default: throw new Bad("The action is not known.");
    }
  } catch (e: any) {
    if (e instanceof Bad) return json({ error: e.message }, e.status);
    console.error("handler error", e?.message ?? e);
    return json({ error: "The server had an error." }, 500);
  }
});
