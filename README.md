# Runsheet

Runsheet is a one-page web app for running events:

- **Hackathons:** team registration, QR passes, check-in at the gate, judging over two rounds,
  reminder emails and downloadable certificates.
- **Workshops:** participants imported from a sheet (or registering themselves), each emailed a
  greeting with their own QR ticket, scanned at check-in.
- **Lunch (both):** the same QR is scanned again at lunch. Only people who checked in get lunch,
  and only once. A second scan shows "Lunch already taken".
- **Certificates (both):** after the event, everyone is emailed their certificate with a download
  button and a **Share on LinkedIn** button that hands LinkedIn the certificate and a ready post.

The whole app is `index.html`. There is no build step.

## How it fits together

| Part | What it does | Where it lives |
|---|---|---|
| `index.html` | Everything people see and click | This repository, served by Cloudflare Pages |
| Supabase | Database, organizer logins, file storage for certificate designs | Supabase project `pketegrmjmzbfokrgdgi` |
| Supabase Edge Functions `send-pass` and `send-reminders` | Send pass links and reminder emails | Supabase project, not in this repository |
| Supabase Edge Function `send-ticket` | Sends workshop tickets with the QR code | [`supabase/functions/send-ticket/index.ts`](supabase/functions/send-ticket/index.ts) |
| Supabase Edge Function `send-certificates` | Sends certificate emails after the event | [`supabase/functions/send-certificates/index.ts`](supabase/functions/send-certificates/index.ts) |
| Supabase Edge Function `email-status` | Asks Brevo who received their email, for **Check delivery** | [`supabase/functions/email-status/index.ts`](supabase/functions/email-status/index.ts) |
| Database update for certificate emails | Adds certificate ids, the public certificate page and the `certificates` storage bucket | [`supabase/migrations/20270103_certificate_emails.sql`](supabase/migrations/20270103_certificate_emails.sql) |
| Database update for workshops and lunch | Adds the event type and the lunch time | [`supabase/migrations/20270102_workshops_and_lunch.sql`](supabase/migrations/20270102_workshops_and_lunch.sql) |
| Brevo | Delivers the emails for these functions | Brevo account, key stored as a Supabase secret |

The page also loads three libraries from jsDelivr: `@supabase/supabase-js@2.45.4`,
`qrcode-generator@1.4.4` and `jsqr@1.4.0`, plus fonts from Google Fonts.

The Supabase key in `index.html` is the public "anon" key, which is meant to be visible in
a web page. The data stays protected by Supabase's Row Level Security rules. Never put the
`service_role` key or the Brevo API key in this repository.

## Deploying on Cloudflare Pages

1. In the Cloudflare dashboard, go to **Workers & Pages**, then **Create**, then **Pages**,
   then **Connect to Git**.
2. Choose this repository and set the production branch to `main`.
3. Set the framework preset to **None**. Leave the build command empty and set the build
   output directory to `/`.
4. Click **Save and Deploy**.

Every change merged into `main` then goes live automatically. Pull requests get their own
preview address, so you can try a change before merging it.

## After deploying to a new address

1. In Supabase, open **Authentication**, then **URL Configuration**. Set **Site URL** to the
   new address and add it to **Redirect URLs**. Sign-up confirmation emails use this address.
2. Sign in on the new address and open each event once. The app saves the address it is
   opened from and uses it for the pass links in emails. You can also set it by hand under
   **Setup**, then **Website address**.

## Setting up workshops and lunch (one time)

Until these steps are done the app works as before: the Lunch tab explains what is missing,
and choosing "Workshop" for a new event asks you to run the database update first.

1. **Database update.** In Supabase, open **SQL Editor**, click **New query**, paste the whole of
   [`supabase/migrations/20270102_workshops_and_lunch.sql`](supabase/migrations/20270102_workshops_and_lunch.sql)
   and click **Run**. It only adds things and is safe to run twice.
2. **Ticket email function.** In Supabase, open **Edge Functions**, then **Deploy a new function**,
   then **Via Editor**. Name it exactly `send-ticket`, replace the sample code with the whole of
   [`supabase/functions/send-ticket/index.ts`](supabase/functions/send-ticket/index.ts), and click
   **Deploy function**.
3. **Brevo key.** In Supabase, open **Edge Functions**, then **Secrets**. If there is no secret
   called `BREVO_API_KEY`, add it with your Brevo API key (Brevo, top-right menu, **SMTP & API**,
   **API keys**). Optionally add `MAIL_FROM_EMAIL` (a sender verified in Brevo) and
   `MAIL_FROM_NAME`. Without them the first verified sender in Brevo is used.

If `send-ticket` is not deployed yet, the app falls back to `send-pass`, which emails a link to
the ticket page without the QR code in the email, and says so.

## Running a workshop

1. **New event**, choose **Workshop**.
2. **Participants**, then **Import from a sheet**: paste the rows from Google Sheets (header
   included) or upload a CSV. Only a name column is required; email, phone and organisation are
   picked up when present. You can also **Add a participant** by hand or share the registration
   link.
3. In the **Emails** box, click **Email N people not emailed yet** (the dialog after importing
   offers the same). Everyone gets a greeting with their QR ticket and a link to it.
   The venue and start time from **Setup**, then **Reminder email**, are included when filled in.
4. On the day: **Check-in**, then **Scan a ticket**. At lunch: **Lunch**, then **Scan for lunch**.
   Green means give lunch, yellow means lunch was already taken, red means the person did not
   check in.

## Emailing everyone and checking who got it

Importing a sheet never emails anyone by itself. After an import, Runsheet says how many people
were added and offers **Email N people now**; you can also choose **Later**. The **Emails** box on
the Participants (or Registrations) tab always shows:

- how many people were **emailed**, with the percentage,
- how many were **delivered**, after you click **Check delivery**,
- how many **did not get it**, with each person's name and the reason: no email address, an
  address Brevo refused, an address that bounced, or a likely typo such as `gmial.com`.

Each person in that list has **Fix email** (opens their row with the address selected) and
**Send** or **Send again**. Changing someone's email address marks them as not emailed, so the
**Email N people not emailed yet** button includes them again. People who were already emailed
are never emailed twice by that button.

"Emailed" means Brevo accepted the email. **Check delivery** asks Brevo what happened next, so
wait a few minutes after sending before you rely on it. It needs the `email-status` function:
in Supabase, open **Edge Functions**, then **Deploy a new function**, then **Via Editor**, name it
exactly `email-status`, paste [`supabase/functions/email-status/index.ts`](supabase/functions/email-status/index.ts)
and click **Deploy function**. It uses the same `BREVO_API_KEY` secret and does not change any
data.

## Setting up certificate emails (one time)

Do the workshop steps above first. Then:

1. **Database update.** In Supabase, open **SQL Editor**, click **New query**, paste the whole of
   [`supabase/migrations/20270103_certificate_emails.sql`](supabase/migrations/20270103_certificate_emails.sql)
   and click **Run**.
2. **Certificate email function.** In Supabase, open **Edge Functions**, then
   **Deploy a new function**, then **Via Editor**. Name it exactly `send-certificates`, replace
   the sample code with the whole of
   [`supabase/functions/send-certificates/index.ts`](supabase/functions/send-certificates/index.ts)
   and click **Deploy function**. It uses the same Brevo secrets as `send-ticket`.

## Sending certificates after the event

1. Open the event, go to **Setup**, then **After the event**, then **Certificates**. Design the
   certificate and tick **Let participants download certificates**. Tick
   **Only for people who checked in** if people who did not come should not get one.
2. Under **Email certificates**, check the **LinkedIn post**. It mentions AWS by default. You can
   use `{name}`, `{event}` and `{link}` (a page that shows that person's certificate).
3. Click **Email certificates**. Your browser draws each certificate and stores it, then the
   emails go out. Keep the page open until it says how many were sent.

Each email has the certificate, a **Download certificate** button, the certificate attached,
and a **Share on LinkedIn** button. That button opens a page with the post already written,
which the person can edit:

- **On a phone**, one tap opens the share menu. Choosing LinkedIn adds the certificate as a
  picture, and the post text is copied so it can be pasted if LinkedIn does not fill it in.
- **On a computer**, **Copy post and open LinkedIn** opens a new LinkedIn post to paste the text
  into, and **Copy certificate** copies the picture to paste under it.

LinkedIn does not let other websites open its post box with a picture or text already filled
in, which is why the text and picture are pasted. LinkedIn also only makes a real tag of
`@AWS` when the person picks it from LinkedIn's list, so the page tells them how.

## Checking that email works

1. Sign in, open an event, go to **Setup**, then **Reminder email**, add a venue and click
   **Send me a test**. This emails only you.
2. Register a test team through the event's registration link using your own email. The pass
   email should arrive within a minute.
3. For a workshop, add yourself as a participant and click **Email ticket** on your row.
   For certificates, check yourself in, then use **Email certificates** in **Setup**.
4. If nothing arrives, check **Supabase**, then **Edge Functions**, then **Logs** for
   `send-pass`, `send-reminders`, `send-ticket` and `send-certificates`, and the transactional
   email logs in Brevo. **Check delivery** on the Participants tab shows the same per person.
5. If Brevo refuses the key, **Check delivery** opens a dialog with Brevo's own message and the
   fix. The most common cause is Brevo's IP blocking: Supabase sends from changing addresses, so
   in Brevo open **Security**, then **Authorised IPs**
   ([app.brevo.com/security/authorised_ips](https://app.brevo.com/security/authorised_ips)) and,
   under **Blocking unauthorized IP addresses**, set **API keys** to **Deactivated**. Other
   causes it recognises: a key limited so it cannot read email logs (set **Transactional email**
   to **All** on the key), an SMTP key (`xsmtpsib-`) instead of an API key (`xkeysib-`), or a key
   that was deleted.
   The sender address must be verified in Brevo.

## Checking Supabase security

Open the live site, press F12, open the **Console** tab and paste the contents of
[`tools/live-check.js`](tools/live-check.js). It uses made-up IDs and sends no email. Its only
write is an anonymous certificate upload, which must be refused. Every row in the table it
prints should say PASS.
