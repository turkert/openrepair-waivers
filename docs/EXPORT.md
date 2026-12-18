# Export: your data is yours

Four exports, in Settings, Export and health, or through the API. Each one writes an `export.created` audit event.

## Signings as CSV

`GET /api/export/signings.csv` (managers and admins). One row per signing: id, dates, status, document, version and its hash, channel, customer name, phone and email, device make, model and serial, ticket number, record id, verify code, record hash, whether it was signed offline, and void details.

Every cell is quoted. A cell that starts with `=`, `+`, `-` or `@` gets a leading apostrophe, so a spreadsheet never runs it as a formula. The file starts with a byte order mark so spreadsheet apps read accents right.

## One document as CSV

`GET /api/export/template.csv?template=liquid-damage` (managers and admins; slug or id). One row per signing of that document. After the fixed columns (signing id, dates, status, version, customer, device, ticket number, record id, verify code and record hash) come:

- `field_<short name>`: one column per field, over every published version. The newest version's fields come first, then fields only older versions had. The short name is the one set in the template editor.
- `point_<short name>`: one column per point the customer marks, holding `ticked` or the initials.

Signed and voided rows with a record read the sealed record, so each cell is exactly what was signed. A field a condition hid is empty. Rows still waiting hold only what staff filled in. The same quoting and formula guard as the signings CSV.

## Signed copies in one archive

`GET /api/export/copies.zip?from=2026-12-01&to=2026-12-31&template=liquid-damage&audit=1` (managers and admins). Every parameter is optional. `from` and `to` are the signed date (UTC days). A ZIP archive with:

- `README.txt`: what the archive holds and how to check a copy.
- `index.csv`: one row per record with record id, verify code, status, document, version, customer name, ticket number, signed time, record hash, and the file name and SHA-256 of the signed copy and of the audit report.
- `signed-copies/<date>-<verify code>.pdf`: the same PDF as the single download on the record view, byte for byte, so the PDF check on the verify page accepts it. A voided record carries its void stamp.
- `audit-reports/<date>-<verify code>.pdf`, only with `audit=1`: the audit report of each record. The chain is checked once for the whole archive and each report shows that result.

One archive takes at most 200 records, so a shop on the free Cloudflare plan stays inside its memory and time limits. A range with more is refused with the count: pick a shorter range or one document. A range with none answers 404. Files are stored without compression. The export writes one `export.created` event with the count, the range and the document, never names.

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
