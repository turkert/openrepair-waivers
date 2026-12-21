# OpenRepair Waivers: product truth

The single source of truth for what OpenRepair Waivers is and does. The README, any website, guides, FAQ and posts must agree with this file. If a feature is not listed under "What it does today", do not claim it. Planned features are described as "we're working on it".

- **Version described:** 0.1.0
- **Last checked against the code:** 2026-12-13, with the device condition record (unreleased, after 0.1.0)
- **Source code:** https://github.com/turkert/openrepair-waivers
- **License:** MIT (free to use, change and share, including commercially)
- **Made by:** OpenRepair Waivers, an independent open source project. Staff screens include links to the Parts4Cells parts catalog (see "Parts links").

## In one sentence

OpenRepair Waivers is free, open source software that lets a repair shop get intake documents signed on a tablet, a phone or by link, and keep them in a searchable archive with an audit trail, all in the shop's own free Cloudflare account.

## Who it is for

- **Main audience:** independent phone, tablet and computer repair shops, from one technician to a small team.
- **Also fits:** any shop that takes in a customer's item and wants terms signed first.
- **Not built for:** multi location chains, or anyone who needs a qualified or certified electronic signature.

## What it costs

| | Cost |
|---|---|
| The software | Free. No subscription, no per waiver, per device or per user fee, no limits |
| Hosting | Free on the Cloudflare Workers Free plan for a typical shop. Cloudflare's own limits apply |
| Optional extras the shop pays for directly | Email sending through its own Resend account beyond Resend's free plan, its own domain name |

The project does not host shops, store their data or charge for anything. There is no paid version.

## Legal notice

The starter templates are a starting point, not legal advice. We do not say any template, signature or record is valid, binding or enforceable in any place. Laws differ by place. Shops should have a lawyer in their area review their documents. The app shows this notice on every template screen.

## How a shop gets it

1. Click **Deploy to Cloudflare** on the GitHub page.
2. Sign in to (or create) a free Cloudflare account and a free GitHub account.
3. Click **Deploy**. Cloudflare creates the app and its database.
4. Open the new address and create the owner account straight away. The first visitor to a fresh install becomes its admin. A `SETUP_CODE` secret set in Cloudflare before opening adds a code check.

It also runs on Node.js 22.5 or newer on the shop's own computer, with the data in one SQLite file. A Cloudflare install is a copy in the shop's GitHub account and does not update by itself.

## What it does today

### Signing
- Start a signing from the staff app, the kiosk, the REST API or MCP: pick a template, enter customer and device details and the ticket number.
- Device condition record at intake: whether the device turns on, visible damage by area with short notes, the functions that could not be checked, notes for the customer and up to 8 photos (JPEG, made smaller in the browser). Staff can change it until the customer agrees to sign on screen; then it is locked. The customer sees it above the document and must tick one box to say they checked it. The sealed record holds every value with its label, the hash of the wording and the SHA-256 of each photo; the PDF copy prints them. See docs/CONDITION.md.
- Other people signing the same document: staff add up to three more signers (Parent or guardian, Device owner, Account holder or Other signer) with their names. Each one ticks a box, types their name and signs on the same screen after the customer, and one sealed record holds every signature. The PDF copy prints them all; the verify page shows how many people signed, without names. See docs/SIGNING.md.
- Three ways to sign: tablet kiosk mode at the counter, a QR code the customer scans with their own phone, or a link (copied, or emailed when email is set up).
- The customer sees the consent to sign electronically first, then the document, then ticks or initials each point, types their name and signs by drawing or by typing with a confirm step. The typed way works with a keyboard only. The record says which way was used.
- The customer gets a PDF copy by download from their link, or by email when email is set up.
- PDF copies and audit reports print Latin letters with every accent (for example Turkish, Polish, Czech, Romanian, Vietnamese), Greek and Cyrillic with DejaVu Sans, an open font that ships with the app and is embedded in the file, cut down to the letters it uses. Files whose letters all fit the standard PDF fonts are unchanged. See docs/PDF.md.

### Languages
- The customer sign page follows the language of the template being signed: the consent step, instructions, buttons, error messages, the device condition and other signers sections and the thank you screen. English, Spanish, French, German and Portuguese today; a template in another language gets the English sign page. The record stores the language and the exact wording the customer saw, with its hashes. The translated wording is a starting point: have someone who speaks the language well read it. See docs/LANGUAGES.md.

### Offline
- On a kiosk tablet, when the connection drops after the document is on screen, the signing goes on and is kept on the tablet. It syncs when the connection is back. The record shows it was signed offline, with the tablet times and the server receive time. A sync is accepted once. A sync that does not match its document is kept for review, not dropped.

### Templates
- Six starter templates: repair terms, data loss consent, liquid damage disclaimer, abandoned device terms, parts quality acknowledgement, collection sign off.
- Every word is editable in the template editor, with preview as customer and drafts. Shops add their own points, tick boxes, initials and fields. Prices, periods and warranty terms are blank fields the shop fills in.
- Every published version is kept and fingerprinted. A signed record always points to the exact version the customer saw.
- Conditional blocks: a heading, paragraph, point or field can be shown only when an earlier staff or customer field has a given answer (is one of, is not one of, has an answer, has no answer). Staff answers settle it when the signing is made; customer answers show or hide blocks on the sign page as they answer. A hidden block is never required. The sealed record holds only what the customer was shown and lists the block numbers left out. See docs/TEMPLATES.md.

### Returning customers
- Per template, the shop sets how long a signature counts: a number of days after signing, a cut off date for older signatures, and whether a new version asks for a new signature. Any of them, or none. A change is an audit event; signed records are never changed.
- On New signing, typing the customer's email or phone shows the newest signed copy of the chosen document and of any other document, and whether it still counts or the customer should sign again. Matched by email or the last 9 digits of the phone, never by name; the name on the record is shown so staff can check. The record view says whether a signed copy still counts and links to a newer one. In the API and the MCP server too. See docs/VALIDITY.md.
- Running out soon: a list of signed documents that reach the end of their template's time limit in the next 7 to 90 days (and, if asked, those that ran out recently), soonest first, with the customer's contact details. Customers who already signed again are left out. Sign again starts a new signing with the details filled in. A dashboard count for the next 14 days. The app does not send reminders on its own. In the API and the MCP server too.

### Archive
- Search by customer name, phone, email, device, serial or IMEI, ticket number and date. Filter by document and status.
- Staff notes on a signing. Void with a reason. Notes and voids never change the sealed record.

### Proof and audit trail
- Every step is stored in an append only audit trail with the time, a digest of the device details and a SHA-256 hash chained to the event before it.
- Each completed signing is sealed into a record with its own hash and a short verify code.
- A public verify page shows whether a record and the chain are intact, without showing personal data. Anyone can drop a PDF copy on the page to check it.
- The health check and Settings, Export and health check the whole chain.
- Limits, stated plainly: the shop controls its own database, so the chain shows a record was not changed by accident or by a casual edit. It is not a qualified or certified electronic signature.

### Export and data ownership
- Single PDF download, signed copies of a date range as one ZIP archive with an index of file and record hashes (and the audit reports if asked), CSV export of the archive, one document as CSV with a column per field and per point, full JSON export of everything except secrets, and a checker (`npm run check-export`) that re-hashes every record and walks the chain from the export alone.
- No telemetry. The app only contacts services the shop sets up.
- The shop sets how long IP addresses and browser details are kept before they are blanked. Blanking does not break the chain.

### Staff
- Unlimited users with tech, manager and admin roles, managed in Settings, Staff. Login throttling. Two-step sign in with any authenticator app and recovery codes, which an admin can require for every staff member. Single sign-on with the shop's own identity provider over OpenID Connect, optionally as the only way in for staff (admins keep their password). API keys, with a read only option. Kiosk tablets with their own keys, listed and revoked by managers.

### Connectors
- **Email:** the shop's own Resend key. Sends the signing link and the signed copy.
- **Text messages:** the shop's own Twilio account (the same TWILIO_SID, TWILIO_TOKEN and TWILIO_FROM variables as OpenRepairPOS) or any SMS gateway behind a webhook. Sends the signing link, with a default country code for numbers typed without one and a test text in Settings.
- **Webhooks:** any number (up to 20), each with an event filter and an HMAC secret, 8 tries over about 45 hours, a delivery log with Retry now.
- **REST API:** everything the staff app does. Reference in `docs/API.md`, checked against the code by a test.
- **MCP server** at `/mcp` with an API key, for ChatGPT and Claude: list and read templates, start a signing and get its link, send a link by email or text message, find and read signings and records, verify a record, add a note, void, check a returning customer, list signed documents that run out soon, daily summary.
- **OpenRepairPOS:** after a signing with a ticket number, adds a note on that ticket with the verify link and record hash.

## Parts links

Staff screens link to the Parts4Cells catalog (a wholesale phone parts supplier).

- **Where it appears (staff side only):** a parts supplier panel on the staff dashboard with a parts search box, and a parts link beside the parts quality acknowledgement template in the editor.
- **Where it never appears:** template text, the sign page, the kiosk, the verify page, PDFs, emails, webhooks or MCP tools. Customers never see it.
- **Links** to parts4cells.com carry a fixed campaign tag (`utm_source=openrepair-waivers`, `utm_medium=referral`, `utm_campaign=app_parts_links`), the same for every shop. The app sends no data to Parts4Cells.

## We're working on it

SMTP email when self hosting, device photos inside the PDF copy and in an optional R2 bucket, the signed copy link by text message, re sign prompts on the kiosk and from an OpenRepairPOS ticket, other signers signing by their own separate link, a template that asks for a parent or guardian on its own, more sign page languages, PDF copies in Chinese, Japanese, Korean, Arabic and Hebrew letters, PDF copy and audit report labels in the customer's language, customer field messages in the customer's language, importing an export into a new install, tags and retention rules, starting a signing from an OpenRepairPOS ticket, optional trusted timestamps, a website embed, template import and export, a Docker file and a backup helper.

## Things not to claim

- That any template or signature is valid, binding, compliant or court approved anywhere.
- Any feature not listed under "What it does today".
- Any number of shops, signatures, reviews or testimonials.
- That the shop can turn off or change the parts supplier.
