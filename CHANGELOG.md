# Changelog

All notable changes to this project are listed here. Dates are in UTC.

## Unreleased

### Added
- The Deploy to Cloudflare setup page now explains each value: descriptions for SETUP_CODE, PASSWORD_ITERATIONS and the SHOP database in package.json, and a .dev.vars.example so the page asks for a setup code. The README install steps follow the new page.
- Two-step sign in for staff: a 6 digit code from any authenticator app (TOTP) after the password, ten single use recovery codes, an account page to turn it on or off and make new codes, an admin reset for a lost phone, and a shop setting to require it for every staff member. Leaving kiosk mode asks for the code too. Wrong codes are limited per staff member. Database migration 10. Four new audit event types. The secret and recovery codes are left out of the full export.
- Single sign-on for staff with the shop's own identity provider over OpenID Connect (Google Workspace, Microsoft Entra ID, Okta, Auth0, Keycloak and others): the authorization code flow with PKCE, ID tokens checked for an RS256 or ES256 signature from the provider's published keys, issuer, audience, expiry and nonce. The first sign in links the provider account to the staff member with the same verified email; nobody is created by single sign-on. Two-step sign in still asks for its code after single sign-on. A setting makes single sign-on the only way in for staff, with admins keeping their password. Admins can add staff without a password and unlink a provider account. A new Settings tab with a provider check. Database migration 11, two new audit event types, a new rate limit (sso_ip). docs/SSO.md.
- test/sso.test.js runs the whole single sign-on against a small fake provider: wrong state, missing or expired state cookie, wrong audience, issuer, nonce or key, expired tokens, alg none and HS256, unverified email, unknown and turned off staff, takeover by another account, two-step sign in, the password rule and unlinking.
- The Node.js server now keeps every Set-Cookie line of a response.
- Device condition record at intake: whether the device turns on, visible damage by area with a short note, the functions that could not be checked, notes for the customer and up to 8 JPEG photos made smaller in the browser. Set on New signing or the signing page, locked once the customer agrees to sign on screen (by the app and by database triggers). The customer sees it above the document and must tick one box. The sealed record gets a condition section with every value and label, the wording hash and the SHA-256 of each photo; the signed PDF prints it. New routes PUT /api/signings/:id/condition and POST, GET and DELETE /api/signings/:id/photos, and GET /api/sign/:token/photos/:photo for the customer. Database migration 12, audit events condition.recorded, photo.added and photo.removed. Photos are in the full export and the export check re-hashes them. docs/CONDITION.md.
- Text messages: staff send the signing link by SMS through the shop's own Twilio account or its own SMS gateway (any https address that takes a JSON POST, with an optional bearer token). A fresh link each time, never stored, and the older link stops working; if the text fails, the link stays on screen to copy. A default country code for phones typed without one. The same TWILIO_SID, TWILIO_TOKEN and TWILIO_FROM variables as OpenRepairPOS. A Text messages tab in Settings with a test text, buttons on the ready screen and on a waiting signing, POST /api/signings/:id/sms and POST /api/settings/sms/test, by sms in the MCP tool send_signing_link, and a new rate limit (sms_user, 30 texts an hour per staff member or API key). Tokens are never returned or exported. No database migration.
- test/sms.test.js: phone number forms, the text, settings checks, Twilio and gateway requests against a stub, fresh links, provider errors, numbers that cannot take a text, redirects, the test text, the limit, deployment variables and the MCP option.
- test/condition.test.js: input rules, photo limits and hashes, the customer tick and the changed while signing check, the lock (app and database), the sealed section, the PDF and its verify check, the export check, and that the staff app labels match the customer wording.
- test/two-factor.test.js: the RFC 6238 and RFC 4226 test vectors, both sign in steps, code reuse, clock drift, ticket expiry and forgery, the wrong code limit, recovery codes, the kiosk, the admin reset, the shop requirement and that no secret leaves the app.
- test/deploy-config.test.js checks that every binding, var and secret has a description, that the setup code never ships with a value and that .dev.vars stays out of git.

## 0.1.0 (2026-12-09)

The first release: everything a shop needs at the counter on day one.

### Added
- Offline signing on a kiosk tablet: when the connection drops after the document is on screen, the signing goes on and is kept on the tablet, then sent in one sync when the connection is back (POST /api/sign/:token/sync). The record holds offline: true and offline_details with the tablet times and the server receive time, and offline.synced is written. A sync is accepted once; a sync that does not match its document, or comes after a void or expiry, is kept for review (GET /api/offline-held). A service worker keeps the kiosk and sign page files on the tablet, never API data. docs/OFFLINE.md.
- Email with the shop's own Resend key: Send by email for the signing link (a fresh link each time, never stored), and the signed copy as a PDF to the customer after signing, with copy.sent. POST /api/signings/:id/email.
- Webhooks: up to 20 endpoints with an event filter, Standard Webhooks style headers and an HMAC SHA-256 signature over id.timestamp.body, 8 tries over about 45 hours, 10 second timeout, no redirects, private addresses refused, 410 and 3 failed events in a row pause the endpoint. A delivery log with Retry now. docs/CONNECTORS.md.
- OpenRepairPOS ticket note: after a signing with a ticket number, a note with the verify code, verify link and record hash on that ticket, with pos.attached.
- An outbox for every outgoing delivery, written in the same transaction as the step it follows, sent from a Durable Object alarm on Cloudflare and every 30 seconds on Node.js. A signing response never waits for a delivery.
- MCP server at /mcp for ChatGPT, Claude and other assistants, with an API key: list_templates, get_template, create_signing, send_signing_link, find_signings, get_signing, get_record, verify_record, add_note, void_signing, daily_summary. Read only keys get read only tools. Results are marked as data, not instructions. docs/MCP.md.
- Exports: signings as CSV with formula guarding, and everything except secrets as JSON, each writing export.created. npm run check-export re-hashes every record and walks the audit chain from an export alone. docs/EXPORT.md.
- Settings in the staff app: shop name, link lifetime, typed signature, how long client details are kept (blanked automatically), staff accounts, email, OpenRepairPOS, webhooks, API keys and MCP, deliveries, export and health. GET and PUT /api/settings. Secrets are never returned.
- docs/API.md, the REST API reference, with a test that fails when it and the route table differ. docs/PRODUCT.md, the product truth. README with the Deploy to Cloudflare button.
- A public text test: no en or em dash, no emoji and no legal validity claim in README, docs, public files and template wording.

### Changed
- Signed records keep the same shape when signed online; offline_details appears only on offline records.

## 0.0.10 (2026-12-08)

### Added
- The public verify page at /verify/<code>: anyone with a verify code sees whether the document was signed or voided and when, the record hash and whether the stored record still matches it, the document name, template version and version hash, how it was signed, the audit events of that document with their times, and whether the audit trail is intact and the record linked into it. No personal details. The page is drawn by the app, so it works with scripts blocked; a form at /verify takes a code in any case, with or without dashes.
- The PDF check on the verify page: drop a PDF copy (5 MB at most) to see whether it is byte for byte a copy the shop issued, or, when it is not, whether the sealed record attached inside it is still the stored one. Plain and compressed attachments are read. Nothing is stored.
- A wrong code and an unknown code get the same answer. Lookups, unknown codes and PDF checks are rate limited per address (verify_ip, verify_unknown_ip, verify_pdf_ip), and a refused lookup keeps the same answer shape.
- New public routes: GET /api/verify/:code and POST /api/verify/:code/check. A link to the verify page on the customer's done screen (not on a shop tablet) and Open the public verify page in the staff proof box.
- docs/VERIFY.md.
- PDF copies, made by our own PDF writer (src/pdf.js) with the standard PDF fonts and no library. The signed copy holds the document as the customer saw it, every point with how and when it was marked, the signature drawn as lines (or the typed name in italic) with Signed by drawing or Signed by typing, the typed name, the time, the signing details, the consent text, and on the last page the verify code, the record hash and an audit summary up to the seal. The sealed record is attached inside the file as record.json, so anyone can check its SHA-256 against the record hash. The same record always gives the same bytes on Node.js and Cloudflare.
- The audit report PDF: every event of one signing in order, with who did it, its hash, the chain check result and its own report hash over the attached events.json.
- Download signed copy and Download audit report in the staff app, and Download my copy on the customer's done screen (not on a shop tablet). New routes: GET /api/records/:id/pdf, GET /api/records/:id/audit.pdf and GET /api/sign/:token/pdf. Every download writes a copy.downloaded event.
- docs/PDF.md.
- Kiosk mode for a shop tablet at /kiosk: a manager starts it from the new Kiosk screen, which signs staff out of that browser. The tablet shows a welcome screen with the shop name and opens a document within a few seconds when staff send one to it. After a signing, after a declined consent, after an unusable link, or after five minutes untouched, the tablet goes back to the welcome screen, so the next customer never sees the last one. Staff leave kiosk mode by tapping the top right corner three times and signing in.
- Kiosk keys (orwk_), shown once and stored only as a hash. Managers list and revoke kiosk tablets; a revoked tablet stops at once. New audit events kiosk.added and kiosk.revoked. New rate limits kiosk_token and kiosk_ip.
- Send a signing to a kiosk tablet from New signing (Hand them this tablet) or later from the signing's own screen. The queue holds no link token: the tablet gets a fresh one when it picks the signing up, and any older link for that signing stops working. New routes: GET, POST /api/kiosks, DELETE /api/kiosks/:id, POST /api/signings/:id/kiosk, and for the tablet GET /api/kiosk/me, GET /api/kiosk/next and POST /api/kiosk/leave.
- QR codes: Show a QR code for their phone on New signing, with a Print the code button. The code is drawn in the browser by public/qr.js, a QR code writer of our own with no library and no outside service. Every link the API returns now carries its QR code as SVG in qr_svg.
- docs/KIOSK.md.
- Template editor: add Heading, Paragraph, Numbered point, Shop field and Signature blocks, move and remove them, insert placeholders from a list, a note for staff, Preview as customer, Save draft and Publish new version with a confirm step. Works on a phone.
- Template drafts: one staff only draft per template, saved in the shop's own database, never hashed, signed or shown to a customer. Publishing removes it. New routes: GET, PUT and DELETE /api/templates/:id/draft, and POST /api/templates/check to run the save rules without saving.
- Templates screen: archived templates listed, a draft saved status, and New template, Edit and Archive or Bring back for managers and admins.
- The parts link beside the parts quality acknowledgement template in the editor, in the side column, outside the document text.

### Changed
- Save errors use the editor wording: "Add a Signature block before you publish.", "{{name}} is not a known field. Check the spelling or pick a field from the list." and the supplier link message.
- Staff app layout no longer scrolls sideways at 320 pixels wide on the templates screens; hidden form parts stay hidden.
- Staff app: setup and sign in screens, a menu by role, and a footer with the version. Built with plain JavaScript, no inline script, and every value set as text.
- Dashboard: signed today, waiting to be signed and links expired this week, the ten newest waiting signings, and the parts supplier panel with a part search and a catalog link.
- New signing screen: pick the document, enter the customer and device, fill the staff fields the template asks for, then copy the link or open it on this tablet.
- Signings archive: search by name, phone, email, device, serial or IMEI and ticket number, with accents and case ignored and the last 4 or more digits of a phone or serial accepted; filters by status, document and date; newest first, 50 per page.
- Search terms in their own table, read through its primary key, and indexes for the dashboard counts and the document filter. A test checks the query plans so no search reads the whole table.
- Signing view: status line, customer and device details, the proof box (verify code, record hash, drawn or typed), staff notes, the void dialog and every audit event in order.
- Staff notes: any staff member can add one; customers never see them; they cannot be changed or removed; each adds a note.added event that holds the note's hash, not its text; a note never changes the sealed record.
- GET /api/dashboard and POST /api/signings/:id/notes. GET /api/signings takes q, template, from and to, and the status words waiting, signed and void. GET /api/status returns the version.
- docs/STAFF-APP.md.
- Project skeleton: one fetch handler shared by Node.js 22.5+ and Cloudflare Workers, SQLite through node:sqlite or a Durable Object, append only migrations, and a /health endpoint.
- Parts links module (Parts4Cells), with a dashboard panel and a template editor parts link on the staff side.
- Security headers and a strict Content-Security-Policy on every response.
- Staff accounts: the first visitor becomes the admin (with an optional SETUP_CODE), three roles (admin, manager, tech), signed session cookies that end on sign out, role change, password change or deactivation, and protection against cross-site form posts.
- Login throttling: 10 failed logins per email and address per 15 minutes, 50 per address per hour, counted in the shop's own database so it works the same on Node.js and Cloudflare. A good login resets the count.
- Rate limits table in src/limits.js with every default in one place. The shop can raise or lower each number, but cannot set it to zero.
- API keys with the orw_ prefix, shown once and stored as a hash. A key acts as manager, or as tech with read only access. Revoked keys stay listed and are refused.
- Templates with versions. A published version is never changed: the database refuses any edit or delete, and changing the wording publishes the next version. Every version carries the SHA-256 of its canonical JSON.
- Template blocks: heading, paragraph, clause (checkbox or initials, optional or required), field (text, number, date or choice, filled by the shop, staff or customer) and signature. Text is plain, with a fixed list of placeholders. A save is refused for an unknown placeholder, a repeated id, more or fewer than one signature block, HTML, a web address or a parts supplier name.
- Six starter templates: repair terms, data loss consent, liquid damage disclaimer, abandoned device terms, parts quality acknowledgement and collection sign-off. They load once on the first start. Every price, period and warranty term is a blank field for the shop to fill in.
- The notice "These templates are a starting point, not legal advice" is returned with every template response and shown on every template screen.
- Canonical JSON for every hash in the app, with shared test vectors.
- Template API: list, read, read one version, create, rename, archive, publish a new version.
- Audit trail: every step is one event, numbered with no gaps and chained by SHA-256 to the event before it. The database refuses any change or removal of an event. A chain check names the first event that was changed, removed or reordered, and a stored head catches events cut from the end.
- Events for every published template version (the six starter templates are recorded as published by the app itself), new and changed staff accounts, and new and revoked API keys. Staff and key events hold ids and roles only.
- Each event keeps the IP address and user agent in their own columns, covered by the hash only through a salted digest. An admin can blank them for events before a date (POST /api/events/trim); the salt goes too, the chain still checks, and a privacy.trimmed event records it.
- Audit API for managers and admins: GET /api/events (by signing, type or after a number) and GET /api/events/verify (the full walk, or from a given event).
- /health now also reports the audit trail as ok or problem, without its length or hashes.
- docs/AUDIT.md: how the chain works, how to check it yourself, and what it does and does not prove.
- Signing by link: staff start a signing from a template with the customer and device details, and get a private link that works once and expires after 48 hours. Only a hash of the link is stored. A signing can also start as a draft and be sent later.
- The customer sign page at /s/<link>: a consent step before the document, every placeholder filled in, a tick box or initials for each point, customer fields, the typed full name and a signature. Signing can be drawn or typed, and the typed way works with a keyboard only. Readable at 320 px wide, light and dark.
- Sealed records: the document exactly as shown, the answers, each mark with its time, the signature, the consent wording and its hash, and the hash of the last audit event before sealing. The record hash is the SHA-256 of its canonical JSON, and the database refuses any change to a sealed record.
- Audit events for every step of a signing, in a fixed order, with no customer name, contact details, initials or signature in the event data.
- A template with a blank required shop value cannot be used until the shop fills it in.
- Void a signing with a reason (managers and admins). A signed record stays exactly as it was.
- Signing API: list, start, read, send a draft, void, read a record, and the public sign routes. Rate limits per link, per address and for refused submits.
- docs/SIGNING.md: how a signing runs, what a record holds, the events it writes, and how to check a record yourself.
