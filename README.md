# Runsheet

Runsheet is a one-page web app for running a hackathon: team registration, QR passes,
check-in at the gate, judging over two rounds, reminder emails and downloadable certificates.

The whole app is `index.html`. There is no build step.

## How it fits together

| Part | What it does | Where it lives |
|---|---|---|
| `index.html` | Everything people see and click | This repository, served by Cloudflare Pages |
| Supabase | Database, organizer logins, file storage for certificate designs | Supabase project `pketegrmjmzbfokrgdgi` |
| Supabase Edge Functions `send-pass` and `send-reminders` | Send pass links and reminder emails | Supabase project, not in this repository |
| Brevo | Delivers the emails for those two functions | Brevo account, key stored as a Supabase secret |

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

## Checking that email works

1. Sign in, open an event, go to **Setup**, then **Reminder email**, add a venue and click
   **Send me a test**. This emails only you.
2. Register a test team through the event's registration link using your own email. The pass
   email should arrive within a minute.
3. If nothing arrives, check **Supabase**, then **Edge Functions**, then **Logs** for
   `send-pass` and `send-reminders`, and the transactional email logs in Brevo. The sender
   address must be verified in Brevo.

## Checking Supabase security

Open the live site, press F12, open the **Console** tab and paste the contents of
[`tools/live-check.js`](tools/live-check.js). It only reads data and uses made-up IDs, so it
cannot change anything or send email. Every row in the table it prints should say PASS.
