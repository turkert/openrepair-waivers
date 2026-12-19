# The public verify page

Every signed document gets a verify code, such as `ABCD-EFGH-JKMN`. It is printed on the signed copy, shown to the customer when they finish signing and shown to staff in the signing's proof box. Anyone with the code can open `/verify/<code>` on the shop's own address and check the document.

The page is drawn by the app on the shop's own Cloudflare account or server. It works with scripts blocked, apart from the PDF check. It sends nothing anywhere else.

## What the page shows

- Whether the document was signed, or voided by the shop later, and when.
- The record hash (SHA-256 of the sealed record) and whether the record kept by the shop still matches it.
- The document name, the template version and the template version hash.
- How it was signed (drawn signature, or typed name with a confirm step) and on what (link, QR code or shop tablet).
- When more than one person signed, how many (a count only: `signers` in the API answer, 1 for a single signer).
- The audit events of that document: number, time and what happened.
- Whether the shop's audit trail is intact, and whether this record is linked into it (the record holds the hash of the event before it was sealed).

It shows no personal details: no name, phone, email, device, serial or IMEI, ticket number, IP address, browser details, signature, typed name, field values, staff names or void reason. A test fails if any of these appear on the page or in its API answer.

The page checks that a record has not been changed. It does not say whether a document is legally binding.

## Codes that do not exist

A code that is not a valid code and a valid code that does not exist get the same answer, so the page tells nobody which codes exist. Codes are read in any case, with or without dashes and spaces. The form at `/verify` moves a typed code to its own page.

## Checking a PDF copy

On the page for a code, a customer can choose or drop their PDF copy (5 MB at most). The file goes to the shop's own app, which answers one of:

| Result | Meaning |
| --- | --- |
| `match` | The file is byte for byte a copy this shop issued for this code. PDF copies come out the same every time for the same record, so this is an exact check. A copy saved before the shop voided the signing still matches. |
| `record_only` | The file is not the exact copy, but the sealed record attached inside it (`record.json`) is the stored record. Its pages may have been changed, or a PDF viewer saved it again. Plain and compressed attachments are both read. |
| `no_match` | The file holds an attached file, but it is not the stored record. |
| `no_record` | The file holds no attached record at all. |

The file is not stored and no audit event is written for a check.

## Rate limits

Counted per address, with the defaults in `src/limits.js`. The shop can change each number; zero is refused.

| Limit | Default |
| --- | --- |
| `verify_ip`: lookups | 30 per 10 minutes |
| `verify_unknown_ip`: codes that do not exist | 10 per 10 minutes. Past this, every lookup from that address waits until the window ends |
| `verify_pdf_ip`: PDF checks | 10 per 10 minutes |

A refused lookup gets status 429 with `Retry-After`, and the same answer shape as any other lookup.

## API

Both routes are public and need no sign in.

| Route | Answer |
| --- | --- |
| GET `/api/verify/:code` | 200 with the facts above, or 404 for a code that does not exist, with the same keys (`found` is false) |
| POST `/api/verify/:code/check` | The PDF file as the request body (`Content-Type: application/pdf`). The same facts plus `pdf`: `{ result, match, file_hash, message }`. 413 for a file over 5 MB |

Example:

```
curl https://your-shop.example/api/verify/ABCD-EFGH-JKMN
curl -X POST --data-binary @signed-copy-ABCD-EFGH-JKMN.pdf -H 'Content-Type: application/pdf' https://your-shop.example/api/verify/ABCD-EFGH-JKMN/check
```

The POST must come from the verify page itself or from a tool that sends no `Origin` header, like curl; other web sites are refused.
