// Supabase Edge Function: send-ticket
//
// Emails workshop participants their ticket: a greeting, the QR code they show at check-in,
// and a link to their ticket page. The QR code is drawn inside the email and also attached
// as an image, so it shows even when the email app blocks images.
//
// index.html calls it with one of:
//   { token }                        right after someone registers on the public form. Only
//                                    people who have not been emailed yet get an email, so the
//                                    public form cannot be used to send the same email again.
//   { event_id, participant_id? }    from a signed-in organizer. Without participant_id it
//                                    emails everyone not emailed yet; with it, that one person,
//                                    also again.
// It answers { ok, sent, failed, remaining, error }.
//
// Secrets (Supabase dashboard: Edge Functions, then Secrets):
//   BREVO_API_KEY     required. Your Brevo API key.
//   MAIL_FROM_EMAIL   optional. A sender address verified in Brevo.
//   MAIL_FROM_NAME    optional. The name people see as the sender.
// Without MAIL_FROM_EMAIL the first active sender in your Brevo account is used.
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are set by Supabase itself.

import qrcode from "npm:qrcode-generator@1.4.4";

const env = (k: string) => Deno.env.get(k) ?? "";
const SUPABASE_URL = env("SUPABASE_URL");
const ANON_KEY = env("SUPABASE_ANON_KEY");
const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const BREVO_KEY = (env("BREVO_API_KEY") || env("BREVO_KEY") || env("SENDINBLUE_API_KEY")).trim();
const PER_CALL = 100; // emails per request; the app asks to press the button again for more
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{8,128}$/;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type Row = Record<string, any>;
type Result = { ok: boolean; sent: number; failed: number; remaining?: number; error?: string };

function reply(body: Result, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const fail = (error: string): Result => ({ ok: false, sent: 0, failed: 0, error });

// Database access through the Supabase REST API. With the organizer's own login, row level
// security decides what they may read. The service key is used only for the public form
// (to find the person who just registered) and to record that the email was sent.
async function db(path: string, auth: string, init: RequestInit = {}): Promise<Row[]> {
  const key = auth === "service" ? SERVICE_KEY : ANON_KEY;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: auth === "service" ? `Bearer ${SERVICE_KEY}` : auth,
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

type Sender = { email: string; name: string };
let senderCache: Sender | null = null;
// The sender address, or an error code when Brevo rejects the key or has no verified sender.
async function sender(eventName: string): Promise<Sender | string> {
  if (env("MAIL_FROM_EMAIL")) return { email: env("MAIL_FROM_EMAIL"), name: env("MAIL_FROM_NAME") || eventName };
  if (!senderCache) {
    const r = await fetch("https://api.brevo.com/v3/senders", { headers: { "api-key": BREVO_KEY, accept: "application/json" } });
    if (r.status === 401 || r.status === 403) return "brevo_key_rejected";
    if (!r.ok) return "sender_missing";
    const list: Row[] = (await r.json()).senders ?? [];
    const s = list.find((x) => x.active);
    if (!s) return "sender_missing";
    senderCache = { email: s.email, name: s.name };
  }
  return { email: senderCache.email, name: env("MAIL_FROM_NAME") || senderCache.name || eventName };
}

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const firstName = (n: string) => String(n || "").trim().split(/\s+/)[0] || "there";

function fmtDate(d: string | null): string {
  if (!d) return "";
  try {
    return new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  } catch {
    return d;
  }
}

// The same code the ticket page shows: "RS:" followed by the ticket code.
function makeQr(code: string) {
  const q = qrcode(0, "M");
  q.addData(`RS:${code}`);
  q.make();
  return q;
}

// The QR code as a table of black and white cells, which most email apps show without
// loading any image.
function qrTable(q: ReturnType<typeof makeQr>, cell = 6): string {
  const n = q.getModuleCount();
  let rows = "";
  for (let r = 0; r < n; r++) {
    let tds = "";
    for (let c = 0; c < n; c++) tds += `<td width="${cell}" height="${cell}" bgcolor="${q.isDark(r, c) ? "#000000" : "#ffffff"}"></td>`;
    rows += `<tr>${tds}</tr>`;
  }
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;font-size:0;line-height:0;margin:0 auto">${rows}</table>`;
}

export function ticketEmail(ev: Row, p: Row, team: Row, link: string) {
  const q = makeQr(p.pass_code);
  const date = fmtDate(ev.starts_on);
  const rem = ev.reminder || {};
  const details = [
    date && ["Date", date],
    rem.time && ["Starts at", rem.time],
    rem.venue && ["Venue", rem.venue],
    team.university && ["Organisation", team.university],
  ].filter(Boolean) as string[][];
  const subject = `Your ticket for ${ev.name}`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f2f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f2f7"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background:#ffffff;border-radius:14px;font-family:Arial,Helvetica,sans-serif;color:#241B35">
<tr><td style="padding:28px 28px 8px">
<p style="margin:0 0 4px;font-size:14px;color:#6B617A">${esc(ev.name)}</p>
<h1 style="margin:0 0 14px;font-size:24px">Hi ${esc(firstName(p.name))}, you are registered!</h1>
<p style="margin:0 0 12px;font-size:16px;line-height:1.5">Thank you for registering for <b>${esc(ev.name)}</b>. We are happy to have you with us.</p>
<p style="margin:0 0 18px;font-size:16px;line-height:1.5">This is your ticket. Show the QR code at check-in.</p>
</td></tr>
<tr><td align="center" style="padding:0 28px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border:2px solid #241B35;border-radius:12px"><tr><td align="center" bgcolor="#ffffff" style="padding:20px;border-radius:12px">
<p style="margin:0 0 12px;font-size:20px;font-weight:bold">${esc(p.name)}</p>
${qrTable(q)}
<p style="margin:12px 0 0;font-size:18px;letter-spacing:3px;font-weight:bold">${esc(p.pass_code)}</p>
</td></tr></table>
</td></tr>
<tr><td style="padding:18px 28px 0">
${details.map(([k, v]) => `<p style="margin:0 0 6px;font-size:15px"><b>${esc(k)}:</b> ${esc(v)}</p>`).join("")}
<p style="margin:18px 0"><a href="${esc(link)}" style="display:inline-block;background:#241B35;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px">Open your ticket</a></p>
<p style="margin:0 0 8px;font-size:14px;line-height:1.5;color:#6B617A">If the QR code does not show, open the ticket link or use the attached image. The ticket is for you only, so please do not share it.</p>
<p style="margin:16px 0 28px;font-size:16px">See you there!</p>
</td></tr></table>
</td></tr></table></body></html>`;
  const text = [
    `Hi ${firstName(p.name)}, you are registered!`,
    "",
    `Thank you for registering for ${ev.name}. This is your ticket. Show the QR code at check-in.`,
    "",
    `Your ticket: ${link}`,
    `Ticket code: ${p.pass_code}`,
    ...details.map(([k, v]) => `${k}: ${v}`),
    "",
    "The QR code is also attached as an image. See you there!",
  ].join("\n");
  const gif = q.createDataURL(10, 4).split(",")[1];
  return { subject, html, text, attachment: [{ name: `ticket-${p.pass_code}.gif`, content: gif }] };
}

async function sendOne(from: Sender, to: Row, mail: ReturnType<typeof ticketEmail>): Promise<string> {
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": BREVO_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: from,
      to: [{ email: to.email, name: to.name || undefined }],
      subject: mail.subject,
      htmlContent: mail.html,
      textContent: mail.text,
      attachment: mail.attachment,
      tags: ["runsheet-ticket"],
    }),
  });
  if (r.ok) return "";
  let msg = `${r.status}`;
  try {
    const j = await r.json();
    msg = j.message || j.code || msg;
  } catch { /* keep the status */ }
  return `Brevo: ${msg}`;
}

export async function handle(body: Row, auth: string): Promise<Result> {
  if (!BREVO_KEY) return fail("email_not_configured");
  let ev: Row | undefined, people: Row[], teams: Row[];

  if (typeof body.token === "string" && body.token) {
    if (!TOKEN.test(body.token)) return fail("not_found");
    const t = (await db(`teams?token=eq.${encodeURIComponent(body.token)}&select=id,event_id,token,university`, "service"))[0];
    if (!t) return fail("not_found");
    ev = (await db(`events?id=eq.${t.event_id}&select=*`, "service"))[0];
    teams = [t];
    people = await db(`participants?team_id=eq.${t.id}&pass_email_sent_at=is.null&select=id,team_id,name,email,pass_code&order=created_at`, "service");
  } else if (typeof body.event_id === "string" && UUID.test(body.event_id)) {
    if (!isUser(auth)) return fail("not_allowed");
    ev = (await db(`events?id=eq.${body.event_id}&select=*`, auth))[0];
    if (!ev) return fail("not_allowed");
    let q = `participants?event_id=eq.${ev.id}&select=id,team_id,name,email,pass_code&order=created_at`;
    if (body.participant_id) {
      if (typeof body.participant_id !== "string" || !UUID.test(body.participant_id)) return fail("bad_request");
      q += `&id=eq.${body.participant_id}`;
    } else q += "&pass_email_sent_at=is.null";
    people = await db(q, auth);
    teams = await db(`teams?event_id=eq.${ev.id}&select=id,token,university`, auth);
  } else return fail("bad_request");

  if (!ev) return fail("not_found");
  const site = String(ev.site_url || "").split("#")[0];
  if (!/^https?:\/\//.test(site)) return fail("site_not_set");

  const todo = people.filter((p) => p.email);
  const batch = todo.slice(0, PER_CALL);
  if (!batch.length) return { ok: true, sent: 0, failed: 0, remaining: 0 };
  const from = await sender(ev.name);
  if (typeof from === "string") return fail(from);

  const byId = new Map(teams.map((t) => [t.id, t]));
  let sent = 0, failed = 0, firstError = "";
  for (let i = 0; i < batch.length; i += 5) {
    await Promise.all(batch.slice(i, i + 5).map(async (p) => {
      const team = byId.get(p.team_id) || {};
      if (!team.token) { failed++; firstError ||= "ticket link missing"; return; }
      const err = await sendOne(from, p, ticketEmail(ev!, p, team, `${site}#/ticket/${team.token}`));
      if (err) { failed++; firstError ||= err; return; }
      sent++;
      try {
        await db(`participants?id=eq.${p.id}`, "service", { method: "PATCH", body: JSON.stringify({ pass_email_sent_at: new Date().toISOString() }) });
      } catch (e) {
        console.error("send-ticket: sent, but could not record it", p.id, e);
      }
    }));
  }
  return { ok: failed === 0, sent, failed, remaining: todo.length - batch.length, error: firstError || undefined };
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
  try {
    return reply(await handle(body ?? {}, req.headers.get("Authorization") ?? ""));
  } catch (e) {
    console.error("send-ticket", e);
    return reply(fail("server_error"));
  }
});
