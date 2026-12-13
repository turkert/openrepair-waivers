# Export: your data is yours

Two exports, in Settings, Export and health, or through the API. Each one writes an `export.created` audit event.

## Signings as CSV

`GET /api/export/signings.csv` (managers and admins). One row per signing: id, dates, status, document, version and its hash, channel, customer name, phone and email, device make, model and serial, ticket number, record id, verify code, record hash, whether it was signed offline, and void details.

Every cell is quoted. A cell that starts with `=`, `+`, `-` or `@` gets a leading apostrophe, so a spreadsheet never runs it as a formula. The file starts with a byte order mark so spreadsheet apps read accents right.

## Everything as JSON

`GET /api/export/full.json` (admins). Every table the shop owns: settings, templates, every published version, drafts, signings, clause marks, sealed records, staff notes, the full audit trail, staff accounts, API keys, kiosk tablets, webhooks, held kiosk syncs and device condition photos (base64 JPEG with their SHA-256).

Left out, on purpose: password hashes, API key hashes, kiosk key hashes, link token hashes, webhook secrets, the email and OpenRepairPOS keys, and rate limit counters.

Sealed records and audit events are exactly as stored, so their hashes can be checked again. The export also holds the audit chain head at the time of the export.

## Check an export without the app

```bash
npm run check-export -- openrepair-waivers-export-2026-12-09.json
```

The checker re-hashes every sealed record, walks the whole audit chain from event 1 to the exported head, and checks that each record has its `record.sealed` event with the same hash. It needs only Node.js and this repository, not the shop's app or database. The same check is `checkExport()` in `src/exports.js`.

Importing an export into a new install is something we're working on.
