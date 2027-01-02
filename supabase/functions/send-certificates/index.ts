// Supabase Edge Function: send-certificates
//
// Emails participants their certificate after the event: a thank-you note, the certificate
// image (shown and attached), a download button, and a "Share on LinkedIn" button. That button
// opens the Runsheet share page (#/share/<cert_id>), which hands the certificate and a ready
// post to LinkedIn.
//
// The organizer's browser draws each certificate and uploads it to the public "certificates"
// storage bucket first (see supabase/migrations/20270103_certificate_emails.sql). This
// function only sends the emails.
//
// index.html calls it, signed in as an organizer, with
//   { event_id, participant_ids: [up to 50 ids] }
// It answers { ok, sent, failed, error }.
//
// Secrets: the same as send-ticket. BREVO_API_KEY is required; MAIL_FROM_EMAIL and
// MAIL_FROM_NAME are optional.

const env = (k: string) => Deno.env.get(k) ?? "";
const SUPABASE_URL = env("SUPABASE_URL");
const ANON_KEY = env("SUPABASE_ANON_KEY");
const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const BREVO_KEY = (env("BREVO_API_KEY") || env("BREVO_KEY") || env("SENDINBLUE_API_KEY")).trim();
const PER_CALL = 50; // the app sends people in groups of at most this many
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
// security decides what they may read. The service key is used only to record that the email
// was sent.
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

// The ?v= part makes email apps load the newest image when a certificate is sent again.
const imageUrl = (certId: string, v: number) => `${SUPABASE_URL}/storage/v1/object/public/certificates/${certId}.jpg?v=${v}`;
const fileName = (name: string) => `certificate-${String(name || "participant").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "participant"}.jpg`;

export function certificateEmail(ev: Row, p: Row, site: string) {
  const img = imageUrl(p.cert_id, Date.now());
  const download = `${img}&download=${encodeURIComponent(fileName(p.name))}`;
  const share = `${site}#/share/${p.cert_id}`;
  const date = fmtDate(ev.starts_on);
  const subject = `Your certificate for ${ev.name}`;
  const button = (href: string, label: string, bg: string) =>
    `<a href="${esc(href)}" style="display:inline-block;background:${bg};color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px;margin:0 8px 10px 0">${label}</a>`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f2f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f2f7"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border-radius:14px;font-family:Arial,Helvetica,sans-serif;color:#241B35">
<tr><td style="padding:28px 28px 8px">
<p style="margin:0 0 4px;font-size:14px;color:#6B617A">${esc(ev.name)}${date ? `, ${esc(date)}` : ""}</p>
<h1 style="margin:0 0 14px;font-size:24px">Congratulations, ${esc(firstName(p.name))}!</h1>
<p style="margin:0 0 12px;font-size:16px;line-height:1.5">Thank you for taking part in <b>${esc(ev.name)}</b>. Your certificate is ready.</p>
</td></tr>
<tr><td style="padding:0 28px"><img src="${esc(img)}" width="504" alt="Certificate for ${esc(p.name)}" style="display:block;width:100%;max-width:504px;height:auto;border:1px solid #E3E0EA;border-radius:8px"></td></tr>
<tr><td style="padding:18px 28px 0">
${button(download, "Download certificate", "#241B35")}${button(share, "Share on LinkedIn", "#0A66C2")}
<p style="margin:8px 0 0;font-size:14px;line-height:1.5;color:#6B617A">Share on LinkedIn opens a page with your post already written, which you can edit. It then opens LinkedIn with your certificate. The certificate is also attached to this email.</p>
<p style="margin:16px 0 28px;font-size:16px">Well done, and see you at the next one!</p>
</td></tr></table>
</td></tr></table></body></html>`;
  const text = [
    `Congratulations, ${firstName(p.name)}!`,
    "",
    `Thank you for taking part in ${ev.name}. Your certificate is ready.`,
    "",
    `Download it: ${download}`,
    `Share it on LinkedIn: ${share}`,
    "",
    "The certificate is also attached to this email.",
  ].join("\n");
  return { subject, html, text, attachment: [{ url: img, name: fileName(p.name) }] };
}

async function sendOne(from: Sender, to: Row, mail: ReturnType<typeof certificateEmail>): Promise<string> {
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
      tags: ["runsheet-certificate"],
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
  if (!isUser(auth)) return fail("not_allowed");
  if (typeof body.event_id !== "string" || !UUID.test(body.event_id)) return fail("bad_request");
  const ids = body.participant_ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > PER_CALL || !ids.every((x) => typeof x === "string" && UUID.test(x))) return fail("bad_request");

  const ev = (await db(`events?id=eq.${body.event_id}&select=*`, auth))[0];
  if (!ev) return fail("not_allowed");
  const cert = ev.certificate || {};
  if (!cert.enabled) return fail("certificates_off");
  const site = String(ev.site_url || "").split("#")[0];
  if (!/^https?:\/\//.test(site)) return fail("site_not_set");

  const people = await db(`participants?event_id=eq.${ev.id}&id=in.(${ids.join(",")})&select=id,name,email,cert_id,checked_in_at`, auth);
  const todo = people.filter((p) => p.email && p.cert_id && (!cert.checked_in_only || p.checked_in_at));
  if (!todo.length) return { ok: true, sent: 0, failed: 0 };
  const from = await sender(ev.name);
  if (typeof from === "string") return fail(from);

  let sent = 0, failed = 0, firstError = "";
  for (let i = 0; i < todo.length; i += 5) {
    await Promise.all(todo.slice(i, i + 5).map(async (p) => {
      // The browser uploaded the image just before this call. If it is missing, Brevo cannot
      // fetch the attachment and reports an error, which is passed back to the organizer.
      const err = await sendOne(from, p, certificateEmail(ev, p, site));
      if (err) { failed++; firstError ||= err; return; }
      sent++;
      try {
        await db(`participants?id=eq.${p.id}`, "service", { method: "PATCH", body: JSON.stringify({ cert_sent_at: new Date().toISOString() }) });
      } catch (e) {
        console.error("send-certificates: sent, but could not record it", p.id, e);
      }
    }));
  }
  return { ok: failed === 0, sent, failed, error: firstError || undefined };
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
    console.error("send-certificates", e);
    return reply(fail("server_error"));
  }
});
