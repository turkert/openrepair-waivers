# Changelog

All notable changes to this project are listed here. Dates are in UTC.

## Unreleased

### Added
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
- Built-in parts supplier module (Parts4Cells) in core code, with a dashboard panel and a template editor parts link on the staff side, a startup check, a health check and tests that fail if the module, its placements or its links change.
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
