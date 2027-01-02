// Supabase Edge Function: email-status
//
// Tells the organizer who actually received their email. It asks Brevo what happened to the
// emails sent to this event's participants (delivered, bounced, blocked or still waiting)
// and answers per participant. It covers every Runsheet email sent through your Brevo
// account: tickets, pass links, reminders and certificates.
//
// index.html calls it, signed in as an organizer, with { event_id }.
// It answers { ok, results: [{ id, email, status, reason, at }], truncated, error }.
// Brevo lets this log be read only a few times a minute; when it says "too many requests",
// the answer is { ok: false, error: "rate_limited", retry_in: seconds }.
//   status "delivered"  Brevo handed the email to their inbox provider.
//   status "bounced"    it was refused (wrong address, full mailbox that never cleared, blocked).
//   status "waiting"    no final answer yet.
//
// Secrets: BREVO_API_KEY, the same as the email functions.

const env = (k: string) => Deno.env.get(k) ?? "";
const SUPABASE_URL = env("SUPABASE_URL");
const ANON_KEY = env("SUPABASE_ANON_KEY");
const KEY_SECRET = ["BREVO_API_KEY", "BREVO_KEY", "SENDINBLUE_API_KEY"].find((k) => env(k)) ?? "";
const BREVO_KEY = KEY_SECRET ? env(KEY_SECRET).trim() : "";
// What the organizer needs to find the key in Brevo, never the key itself.
const KEY_INFO = {
  secret: KEY_SECRET,
  kind: /^xkeysib-/.test(BREVO_KEY) ? "api" : /^xsmtpsib-/.test(BREVO_KEY) ? "smtp" : "unknown",
  ends: BREVO_KEY.slice(-4),
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type Row = Record<string, any>;
type Status = { id: string; email: string; status: "delivered" | "bounced" | "waiting"; reason: string; at: string | null };
type Refusal = { error: string; reason: string; detail: string; status: number };
type Result = { ok: boolean; results: Status[]; truncated?: boolean; retry_in?: number; error?: string; reason?: string; detail?: string; key?: typeof KEY_INFO };

function reply(body: Result, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const fail = (error: string): Result => ({ ok: false, results: [], error });

// Why Brevo refused a request, from its answer, so the app can say what to change in Brevo.
async function refusal(r: Response): Promise<Refusal> {
  let detail = "";
  try {
    const j = await r.json();
    detail = [j.code, j.message].filter(Boolean).join(": ");
  } catch { /* no body */ }
  const reason = KEY_INFO.kind === "smtp" ? "smtp_key"
    : /\bip\b|ip address|unrecogni[sz]ed|authori[sz]ed_?ips/i.test(detail) ? "ip_blocked"
    : r.status === 403 || /permission|forbidden|scope|not allowed/i.test(detail) ? "no_permission"
    : /key not found|invalid|not valid/i.test(detail) ? "invalid_key"
    : /not verified|not activated|suspended|blocked account/i.test(detail) ? "account"
    : "unknown";
  return { error: "brevo_key_rejected", reason, detail: detail.slice(0, 300) || `HTTP ${r.status}`, status: r.status };
}

// Database access through the Supabase REST API, with the organizer's own login, so row level
// security decides what they may read. This function never writes to the database.
async function db(path: string, auth: string, init: RequestInit = {}): Promise<Row[]> {
  const key = ANON_KEY;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: auth,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
  });
  if (!r.ok) throw new Error(`database ${r.status}: ${await r.text()}`);
  const text = await r.text();
  return text ? JSON.parse(text) : [];
}

// True when the Authorization header carries a signed-in user, not just the public key.
// Supabase has already checked the signature before the function runs.
function isUser(auth: string): boolean {
  try {
    const part = auth.replace(/^Bearer\s+/i, "").split(".")[1];
    const claims = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    return !!claims.sub && claims.role === "authenticated";
  } catch {
    return false;
  }
}

// Brevo event types that decide whether an email arrived. "opened" and "clicks" are left out
// on purpose: many email apps open emails automatically, so they say little.
const FINAL: Record<string, "delivered" | "bounced" | "waiting"> = {
  delivered: "delivered",
  spam: "delivered",
  hardBounces: "bounced",
  invalid: "bounced",
  blocked: "bounced",
  error: "bounced",
  softBounces: "waiting",
  deferred: "waiting",
};
const REASON: Record<string, string> = {
  delivered: "Delivered",
  spam: "Delivered, but they marked it as spam",
  hardBounces: "The address does not exist or refuses email",
  invalid: "The email address is not valid",
  blocked: "Brevo blocked it, because this address bounced or unsubscribed before",
  error: "Brevo could not send it",
  softBounces: "Their mailbox is full or temporarily unavailable. Brevo keeps trying",
  deferred: "Their email provider delayed it. Brevo keeps trying",
};
// Brevo allows very few requests a minute to its event log (5 a minute on some plans), so
// all kinds of events are read together, in as few pages as possible.
const PAGE = 2500, MAX_PAGES = 4;
const DAY = 86400000;
const short = (t: string) => t.replace(/\s+/g, " ").trim().slice(0, 300);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Brevo's event names, matched loosely ("hardBounces", "hard_bounce" and "hardBounce" alike).
const norm = (t: unknown) => String(t || "").toLowerCase().replace(/[^a-z]/g, "").replace(/s$/, "");
const KIND: Record<string, string> = {};
for (const k of Object.keys(FINAL)) KIND[norm(k)] = k;

type Ev = { type: string; date: string; reason: string };
type Read = { more: boolean } | { refused: Refusal } | { bad: { status: number; detail: string } } | { wait: number };

// One Brevo request. After "too many requests" it waits once if Brevo says the wait is short,
// and it tries again after a temporary Brevo problem.
async function brevoGet(q: URLSearchParams): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`https://api.brevo.com/v3/smtp/statistics/events?${q}`, { headers: { "api-key": BREVO_KEY, accept: "application/json" } });
    if (r.status === 429 && attempt === 0) {
      const reset = waitSeconds(r);
      if (reset > 0 && reset <= 12) { await r.text().catch(() => ""); await sleep(reset * 1000 + 300); continue; }
    }
    if (r.status >= 500 && attempt < 2) { await r.text().catch(() => ""); await sleep(1000 * (attempt + 1)); continue; }
    return r;
  }
}
function waitSeconds(r: Response): number {
  const n = Number(r.headers.get("x-sib-ratelimit-reset") || r.headers.get("retry-after") || "");
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
}

// Every event in the period for the wanted addresses. An empty answer means no events.
async function readEvents(days: number, want: Set<string>, into: Map<string, Ev[]>): Promise<Read> {
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ days: String(days), limit: String(PAGE), offset: String(offset), sort: "desc" });
    const r = await brevoGet(q);
    if (r.status === 401 || r.status === 403) return { refused: await refusal(r) };
    if (r.status === 429) { const w = waitSeconds(r) || 60; await r.text().catch(() => ""); return { wait: w }; }
    const text = await r.text();
    if (!r.ok) {
      let detail = short(text);
      try { const e = JSON.parse(text); detail = [e.code, e.message].filter(Boolean).join(": ") || detail; } catch { /* keep the text */ }
      return { bad: { status: r.status, detail: detail || `HTTP ${r.status}` } };
    }
    let j: Row = {};
    if (text.trim()) {
      try { j = JSON.parse(text); } catch { return { bad: { status: r.status, detail: "Brevo answered with something that is not JSON: " + short(text).slice(0, 120) } }; }
    }
    const list: Row[] = Array.isArray(j.events) ? j.events : [];
    for (const e of list) {
      const type = KIND[norm(e.event)];
      const em = String(e.email || "").toLowerCase();
      if (!type || !want.has(em)) continue;
      if (!into.has(em)) into.set(em, []);
      into.get(em)!.push({ type, date: e.date, reason: e.reason || "" });
    }
    // A full page (or exactly 100 rows, in case Brevo caps pages lower) may have more after it.
    if (list.length !== PAGE && list.length !== 100) return { more: false };
    offset += list.length;
  }
  return { more: true }; // more pages than we read
}

export async function handle(body: Row, auth: string): Promise<Result> {
  if (!BREVO_KEY) return { ...fail("email_not_configured"), key: KEY_INFO };
  if (!isUser(auth)) return fail("not_allowed");
  if (typeof body.event_id !== "string" || !UUID.test(body.event_id)) return fail("bad_request");
  const ev = (await db(`events?id=eq.${body.event_id}&select=id`, auth))[0];
  if (!ev) return fail("not_allowed");
  const people = (await db(`participants?event_id=eq.${ev.id}&select=id,email,pass_email_sent_at`, auth))
    .filter((p) => p.email && p.pass_email_sent_at);
  if (!people.length) return { ok: true, results: [] };

  // From the day before the first email to today. Brevo keeps 90 days. "days" counts in
  // Brevo's own time zone, so there is no date to get wrong.
  const now = new Date();
  const first = Math.min(...people.map((p) => new Date(p.pass_email_sent_at).getTime()));
  const days = Math.max(1, Math.min(90, Math.ceil((now.getTime() - first) / DAY) + 2));
  const want = new Set(people.map((p) => String(p.email).toLowerCase()));
  const found = new Map<string, Ev[]>();
  const r = await readEvents(days, want, found);
  if ("refused" in r) {
    console.error("email-status: Brevo refused", r.refused.status, r.refused.detail);
    return { ...fail(r.refused.error), reason: r.refused.reason, detail: r.refused.detail, key: KEY_INFO };
  }
  if ("wait" in r) return { ...fail("rate_limited"), retry_in: r.wait };
  if ("bad" in r) {
    console.error("email-status: Brevo error", r.bad.status, r.bad.detail);
    return { ...fail("brevo_error"), detail: `Brevo ${r.bad.status} while reading the email log: ${r.bad.detail}`, key: KEY_INFO };
  }
  const truncated = r.more;

  const results: Status[] = people.map((p) => {
    // Only events from (roughly) the last time Runsheet emailed this person count.
    const since = new Date(p.pass_email_sent_at).getTime() - 3600000;
    const mine = (found.get(String(p.email).toLowerCase()) ?? [])
      .filter((e) => new Date(e.date).getTime() >= since)
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    const last = mine[0];
    if (!last) {
      const recent = now.getTime() - new Date(p.pass_email_sent_at).getTime() < 30 * 60000;
      return { id: p.id, email: p.email, status: "waiting", reason: recent ? "Sent a few minutes ago. Check again soon" : "Brevo has no news about this email yet", at: null };
    }
    const why = REASON[last.type] + (last.reason && FINAL[last.type] === "bounced" ? ` (${last.reason})` : "");
    return { id: p.id, email: p.email, status: FINAL[last.type], reason: why, at: last.date };
  });
  return { ok: true, results, truncated: truncated || undefined };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(fail("bad_request"), 405);
  let body: Row;
  try {
    body = await req.json();
  } catch {
    return reply(fail("bad_request"));
  }
  const auth = req.headers.get("Authorization") ?? "";
  try {
    return reply(await handle(body ?? {}, auth));
  } catch (e) {
    console.error("email-status", e);
    // Organizers see what went wrong, so it can be fixed without reading the logs.
    return reply({ ...fail("server_error"), detail: isUser(auth) ? short(String((e as Error)?.message || e)) : undefined });
  }
});
