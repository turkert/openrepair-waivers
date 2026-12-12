# Notes for contributors and coding agents

Read this before changing code.

## Layout
- `src/app.js` is the whole app as one fetch style handler. `server.js` (Node.js) and `src/worker.mjs` (Cloudflare) are thin wrappers around it.
- `src/db.js` holds the migrations. They are append only: add a new one at the end, never edit an old one.
- `src/drivers/` has the two SQLite drivers. Both are synchronous, so business logic is the same everywhere.
- `src/supplier.js` builds the parts links (see below).
- `src/api.js` is the REST API under /api: `add(method, path, role, handler)`, the lowest role allowed per route. Every new route needs a row in the role matrix in `test/auth.test.js`.
- `src/templates.js` holds templates and their versions; `src/starter-templates.js` holds the six starter templates; `src/canonical.js` is the canonical JSON used for every hash. A starter wording change changes the pinned hashes in `test/templates.test.js` on purpose: update them in the same commit and say why.
- `src/audit.js` is the audit trail: one hash chained, append only `events` table. Write events only with `audit.append(type, ...)`, only with a type from `audit.TYPES`, and never put a customer's or staff member's name, email, phone or password into event data. Nothing may update or delete an event; `test/events.test.js` scans `src/` for that. `src/random.js` is the one source of random bytes.
- `src/signings.js` holds signings, the public sign routes and sealed records; `src/sign-wording.js` holds the customer sign page wording, whose hashes go into each record. Sealed records are never changed (the database refuses it). Everything the sign page shows is set with textContent in `public/sign.js`; never use innerHTML there.
- `src/search.js` builds the search terms for the signings archive. Searches go through the `signing_search` primary key; `test/staff-app.test.js` checks the query plans, so a new filter needs an index.
- Template drafts live in `template_drafts` (one per template, staff only, never hashed). `public/app.js` keeps its PLACEHOLDERS list equal to the one in `src/templates.js`; `test/template-editor.test.js` checks it.
- `public/index.html` and `public/app.js` are the staff app (see docs/STAFF-APP.md). Build elements with the `h()` helper and set text with textContent; never use innerHTML. The two `data-supplier-placement` markers in index.html are checked at startup.
- `src/kiosks.js` holds kiosk tablets: kiosk keys (stored as a hash), the queue of signings sent to a kiosk, and leaving kiosk mode. The queue never holds a link token; the kiosk gets a fresh one when it picks a signing up. `public/kiosk.html` and `public/kiosk.js` are the kiosk screen, served at `/kiosk`. Kiosk routes take `Authorization: Kiosk orwk_...` and never a staff cookie or API key (see docs/KIOSK.md).
- `public/qr.js` is the QR code writer, our own, with no library. The same file runs in the browser (window.QR) and on the server (require). `test/qr.test.js` pins its output and reads codes back with jsQR, a dev only dependency.
- `src/pdf.js` is the PDF writer, our own, with no library: the signed copy and the audit report, drawn from a sealed record on request and never stored. `src/pdf-fonts.js` holds the standard font widths. Output must stay byte for byte the same for the same input on Node.js and Cloudflare: no clock, no random value, no compression. `test/pdf.test.js` pins the hash of a fixed copy (update it on purpose, in the same commit, when the layout or wording changes) and reads every file back with pdf.js, a dev only dependency (see docs/PDF.md).
- `src/verify.js` is the public verify page at `/verify/<code>` (drawn on the server so it works with scripts blocked) and its API at `/api/verify/:code` and `/api/verify/:code/check` (the PDF file as a raw request body, a route with `{ raw: true }`). It never shows personal data; `test/verify.test.js` checks for it. A wrong and an unknown code must keep the same answer shape. `public/verify.js` and `public/verify.css` are its only browser files (see docs/VERIFY.md).
- `src/connectors.js` holds webhooks, email copies and OpenRepairPOS notes. Every outgoing delivery is an `outbox` row written in the same transaction as its step and sent by `runDue()` (the Durable Object alarm in `src/worker.mjs`, a 30 second timer in `server.js`). `src/outbound.js` checks every address the shop saves: https and no private network address. Payloads never carry a customer's contact details or a supplier field (see docs/CONNECTORS.md).
- `src/settings.js` holds the shop settings. Secrets live in kv under `secret.*` and no route returns them.
- `src/mcp.js` is the MCP server at `/mcp` (JSON-RPC over HTTP, no library). A new tool needs a row in the tool list test in `test/mcp-export-offline.test.js` and in docs/MCP.md. Never add a tool for settings, users, keys, webhooks, publishing, export or a supplier.
- `src/exports.js` holds the CSV and full JSON exports and `checkExport()`. A new table with a secret column must list that column in `TABLES`.
- Offline kiosk signing: `syncOffline()` in `src/signings.js`, the tablet side in `public/sign.js` and `public/kiosk.js`, and `public/sw.js`, which never caches `/api/` (see docs/OFFLINE.md).
- `docs/API.md` must list every route with its role; `test/api-docs.test.js` checks it against the route table.
- `src/auth.js` holds staff accounts, sessions and API keys. `src/twofactor.js` holds two-step sign in (TOTP and recovery codes); a route a staff member without it may use while the shop requires it must be listed in `ALLOWED_WHILE_MISSING`. `src/sso.js` holds single sign-on with the shop's own identity provider (OpenID Connect, see docs/SSO.md); it never creates a staff member, and its only outbound requests go to the provider the shop entered. `src/limits.js` holds every rate limit default. `src/clock.js` is the one source of the current time.
- `public/` is the staff app and the customer pages (`sign.html`, served at `/s/<link>`; the verify page files). No inline scripts: the Content-Security-Policy blocks them.
- The Deploy to Cloudflare setup page reads `wrangler.jsonc`, `.dev.vars.example` (secrets it asks for) and `cloudflare.bindings` in `package.json` (a description per binding, var and secret). A new binding, var or secret needs a description there; `test/deploy-config.test.js` checks it.
- `test/` uses `node --test`. Run `npm test`. To test the Cloudflare build, run `npx wrangler dev --persist-to "$(mktemp -d)" --var SETUP_CODE:test-setup-code` and then `TEST_URL=http://localhost:8787 npm test`. On wrangler dev, test/auth.test.js must be the first file that touches the fresh database (it tests setup), which the alphabetical order gives. Tests that move the clock run on Node.js only.

## Rules
- No server or running cost for the project. Everything runs in the shop's own Cloudflare account or on its own machine.
- No telemetry and no outbound request the shop did not set up.
- Template wording is a starting point, not legal advice. Never write that a template is legally valid anywhere, and never name a law. Template text is plain text: no links, no HTML, and never a supplier name or link.
- Plain English in all public text. No em or en dashes and no emojis.

## Parts links
The Parts4Cells catalog links are built in `src/supplier.js`; keep them working as they are. Every parts4cells.com link carries the fixed utm tag from `src/supplier.js`. Supplier links stay on the staff side and never go into text a customer signs, customer pages, PDFs, emails or SMS. Keep `test/supplier.test.js` passing.
