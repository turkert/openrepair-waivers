# OpenRepair Waivers

Free, open source intake waivers and signatures for independent phone repair shops.

The customer signs on a tablet at the counter, on their own phone by scanning a QR code, or by a link before they arrive. The shop keeps every signed document in a searchable archive with an audit trail, and the customer gets a PDF copy.

No monthly fee, no per waiver fee, no limit on documents, devices or staff. You deploy it to your own free Cloudflare account in one click, and your data stays in your account.

> **Not legal advice.** The starter templates are a starting point written in plain language. They are not legal advice and we do not say they are valid or enforceable anywhere. Laws differ by place. Have a lawyer in your area review your documents before you use them.

## What it does

| Area | Features |
|---|---|
| Signing | Tablet kiosk mode, QR code on screen or printed, a signing link sent by email or text message, or copied, consent to sign electronically as its own step, a tick box or initials per point, drawn signature or typed signature with a confirm step, plus the typed full name. Up to three more people (a parent or guardian, the device owner, an account holder) can sign the same document on the same screen |
| Languages | The sign page, its buttons and the consent step in English, Spanish, French, German or Portuguese, following the language of each template. A template in another language gets the English sign page |
| Offline | A kiosk tablet keeps a signing going when the connection drops, keeps it on the tablet and syncs it when the connection is back |
| Templates | Six starter templates: repair terms, data loss consent, liquid damage disclaimer, abandoned device terms, parts quality acknowledgement, collection sign off. Edit every word in the template editor, add your own points and fields, show a point, paragraph or field only for some staff or customer answers, and every published version is kept with its own fingerprint (hash) |
| Device details | Make, model, serial or IMEI, ticket number. A device condition record at intake: whether it turns on, visible damage by area, what could not be checked, notes and up to 8 photos. The customer checks it and ticks a box before signing, and it is sealed into the record with a fingerprint of every photo |
| Returning customers | Set how long a signature counts per template: a number of days, a cut off date, or ask again on a new version. When a returning customer's email or phone is typed on New signing, staff see what is already on file and whether they should sign again. A Running out soon list shows signed documents that reach their time limit soon, with Sign again to start a new one |
| Archive | Search by name, phone, email, device, serial, ticket number and date. Filter by document and status. Staff notes. Void with a reason |
| Proof | Every step is written to an append only, hash chained audit trail. Each signed record is sealed with the exact template version shown. A public verify page lets anyone check a record or a PDF copy without seeing personal data |
| PDF | Signed copy with the signature, the audit summary and a verify code, plus an audit report. Names and text in Turkish, Polish, Czech, Vietnamese, Greek, Russian and other Latin, Greek and Cyrillic letters print correctly with a bundled open font |
| Export | CSV export, one document as CSV with a column per field, signed copies of any date range as one ZIP archive with an index of hashes, and a full JSON export of everything, with a checker that re-hashes every record. Your data is yours |
| Staff | Unlimited users with tech, manager and admin roles, login throttling, two-step sign in with any authenticator app (an admin can require it for everyone), single sign-on with your own identity provider (Google Workspace, Microsoft Entra ID, Okta and any OpenID Connect provider), API keys |
| Connectors | Email with your own Resend key, text messages with your own Twilio account or SMS gateway, webhooks signed with HMAC and retried for about 45 hours, a REST API, an MCP server so you can run it from ChatGPT or Claude, and a note on the OpenRepairPOS ticket |

We're working on it: SMTP email when self hosting, other signers signing by their own link, more sign page languages, PDF copies in Chinese, Japanese, Korean, Arabic and Hebrew letters, PDF labels in the customer's language, a website embed. See [docs/PRODUCT.md](docs/PRODUCT.md) for the full list.

## Install

### One click on Cloudflare (recommended, free)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/turkert/openrepair-waivers)

1. Click the button and sign in to Cloudflare and GitHub (both free).
2. On the setup page, fill in **SETUP_CODE** with a private code of your choice and keep it safe. Each field on that page has a short note that says what it is for. Leave the other values as they are.
3. Click **Deploy**. Cloudflare copies the code to your GitHub account and runs it in your Cloudflare account. You get an address like `https://openrepair-waivers.your-name.workers.dev`.
4. Open that address and create the owner account. You type your setup code once here, so nobody else can claim your fresh install. If you left SETUP_CODE empty, the first person to open the address becomes the admin, so open it right away.

It runs on the Cloudflare Workers Free plan. Your data lives in one database (a Durable Object with SQLite) in your own Cloudflare account. We run no server and never see your data.

### On your own computer or server

Requires Node.js 22.5 or newer.

```bash
npm install
npm start      # http://localhost:3000
npm test
```

Your data is one SQLite file in `data/`. Back that folder up. Behind a reverse proxy set `TRUST_PROXY=1`.

## Templates are yours to change

Every template, point, field and setting can be changed in the app. Placeholders such as `{{shop.name}}`, `{{customer.name}}` and `{{device.model}}` are filled in when a signing starts. A signed record always keeps the exact version the customer saw, so editing a template later never changes a document that was already signed. See [docs/TEMPLATES.md](docs/TEMPLATES.md).

## How the proof works, and its limits

Each event (link opened, consent given, point marked, signature given, record sealed, copy sent) is stored with the time, a digest of the device details and a SHA-256 hash that also covers the event before it. Changing or removing any event breaks the chain, and the health check shows it. The customer's PDF carries the record hash, so their copy is an outside witness. See [docs/AUDIT.md](docs/AUDIT.md) and [docs/VERIFY.md](docs/VERIFY.md).

Your shop controls its own database, so this shows that a record was not changed by accident or by a casual edit. It is not a qualified or certified electronic signature. We're working on optional trusted timestamps from a provider you pick.

## Connect ChatGPT or Claude (MCP)

Create an API key in **Settings, API keys and MCP** and add `https://your-address/mcp` as a custom connector, with the key as a Bearer token. You can then ask things like "send the repair terms to the customer on ticket 1042" or "find the data loss consent Maria signed last week". Tools that change data are marked so your client can ask before using them, and a read only key can only look things up. Revoke keys any time. See [docs/MCP.md](docs/MCP.md).

## Email, webhooks and the REST API

- **Email:** add your Resend key and sender in **Settings, Email**. Staff can then send signing links by email, and customers get their signed copy as a PDF.
- **Webhooks:** fire on signing created, sent, opened, completed, voided and expired, and on template published. Each is signed with the header `X-OpenRepair-Waivers-Signature` and retried up to 8 times over about 45 hours. See [docs/CONNECTORS.md](docs/CONNECTORS.md).
- **REST API:** everything the staff app does goes through the same JSON API. Send `Authorization: Bearer orw_...` with a key from Settings. See [docs/API.md](docs/API.md).

## Works with OpenRepairPOS

Enter your [OpenRepairPOS](https://github.com/turkert/openrepairpos) address and an API key in **Settings, OpenRepairPOS**. When a signing with a ticket number is signed, a note with the verify link and the record hash is added to that ticket. Waivers also works fully on its own.

## Parts links

The staff side has links to the Parts4Cells catalog ([parts4cells.com](https://parts4cells.com/?utm_source=openrepair-waivers&utm_medium=referral&utm_campaign=app_parts_links)), a wholesale phone parts supplier, in two places: a parts supplier panel on the staff dashboard, and a parts link beside the parts quality acknowledgement template in the editor.

It never appears in anything your customer sees or signs: not in templates, the sign page, the kiosk, the verify page, PDFs or emails. Links to parts4cells.com carry a fixed campaign tag that is the same for every shop. The app sends no data to Parts4Cells.

## Privacy

No telemetry, no tracking, no phone home. The app only contacts services you set up yourself: your email provider, your SMS provider, your webhooks, your OpenRepairPOS. You can set how long IP addresses and browser details are kept before they are blanked, and the audit trail still checks after blanking.

## Project layout

```
src/worker.mjs       Cloudflare entry point (Worker and Durable Object, with the delivery alarm)
server.js            Node.js entry point
src/app.js           one fetch handler shared by both
src/api.js           REST API, one line per route
src/mcp.js           MCP server
src/signings.js      signings, sealed records, offline sync
src/templates.js     templates and versions; src/starter-templates.js holds the six starters
src/audit.js         hash chained audit trail
src/pdf.js           PDF writer, no library
src/ttf.js           reads the bundled font and embeds only the letters a PDF uses
fonts/               license of the bundled DejaVu Sans font (src/pdf-font-data.js, made by scripts/build-pdf-font.py)
src/connectors.js    webhooks, email copies, OpenRepairPOS notes, with retries
src/exports.js       CSV, per document CSV, ZIP of signed copies and full JSON export, and the export checker
src/zip.js           Small ZIP writer for the archive export
src/supplier.js      staff-side links to the Parts4Cells catalog
public/              staff app, kiosk, sign page and verify page: plain HTML, CSS and JavaScript
test/                tests (node --test)
docs/                how each part works
```

No framework and no build step. Contributors and coding agents: read [AGENTS.md](AGENTS.md) first.

## License

MIT. See [LICENSE](LICENSE). PDF copies embed DejaVu Sans, a free font under its own license, see [fonts/LICENSE-DejaVu.txt](fonts/LICENSE-DejaVu.txt). OpenRepair Waivers is an independent open source project and is not affiliated with any waiver or e-signature vendor.
