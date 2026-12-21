# PDF copies

OpenRepair Waivers makes two PDF files for every signed document: the signed copy and the audit report. Neither is stored. Each one is drawn from the sealed record when someone downloads it, so a PDF never takes space in your database.

The PDF writer is `src/pdf.js`. It uses no library and no outside service. Files use the standard PDF fonts every PDF reader has (Helvetica, Times and Courier) whenever every letter fits them. When a record or report holds other letters, the file is drawn with an open font that ships with the app (see Letters in every language below).

## Letters in every language

The standard PDF fonts cover Western European letters only. When a signed copy or audit report holds any other letter, for example in a Turkish, Polish, Czech, Romanian, Vietnamese, Greek, Russian or Ukrainian name, shop name or template, the whole file is drawn with DejaVu Sans and DejaVu Sans Bold instead, and a typed signature is drawn slanted. The font is embedded in the file, cut down to the letters that file uses, so a copy stays small (most copies with such letters are under 100 KB) and opens the same in every PDF reader. The text can be searched and copied.

The font covers Latin letters with all their accents (including Vietnamese), Greek and Cyrillic, common punctuation and currency signs such as ₺, € and ₽. It does not cover Chinese, Japanese, Korean, Arabic, Hebrew, Thai or the scripts of India yet. Those letters are printed as a question mark and the copy says how many characters were changed; the attached `record.json` always holds the exact text. We're working on it.

Copies whose letters all fit the standard fonts are exactly the same files as before. Copies with other letters that were downloaded before this change were drawn with the standard fonts; the verify page still accepts them as copies the shop gave out.

DejaVu fonts are free to use and share. Their license is in `fonts/LICENSE-DejaVu.txt` and inside each embedded font. The cut down font is built by `scripts/build-pdf-font.py` from the npm package `dejavu-fonts-ttf` 2.37.3 and stored in `src/pdf-font-data.js`, with the SHA-256 of the original and the cut down files. `src/ttf.js` reads it and cuts it down for each file.

## The signed copy

The signed copy holds:

- The document exactly as the customer saw it, with every placeholder filled in.
- Each numbered point with how it was marked: ticked or initialled, and when.
- The signature, drawn as lines from the points the customer drew, or the typed name set in italic. Under it: Signed by drawing or Signed by typing, the typed full name, the time of signing and the exact button label the customer pressed.
- When other people signed too: under the customer's signature, one section per person with their role and name, their signature, their typed name, the time and the box they ticked. Their names and roles are also listed in the details of the signing.
- The details of the signing: customer, phone, email, device, serial or IMEI, ticket number, how it was signed (link, QR code or shop tablet) and the template version.
- The consent to sign on screen, as the customer saw it, and when they accepted it.
- On the last page: the verify code, the record id, the record hash, the template version hash, the hash of the last audit event before the seal, and an audit summary of every event up to the seal.

The sealed record is attached inside the file as `record.json`, byte for byte the record the shop keeps. Its SHA-256 equals the record hash printed on the last page. Most PDF readers list it under attachments. Anyone can check a copy:

```
qpdf --show-attachment=record.json signed-copy-ABCD-EFGH-JKMN.pdf | sha256sum
```

The result must equal the record hash on the last page and in the staff app. If one character of the record changes, the hash changes. The public verify page does this check for anyone who drops the file on it (see `docs/VERIFY.md`).

The same record always gives the same file, byte for byte, on Node.js and on Cloudflare: there is no clock, no random value and no compression in it. Events after the seal (a download, a note) do not change the copy. A signing voided by the shop gets a line at the top of its copy with the date and the reason.

## The audit report

The audit report lists every audit event of one signing, in order: number, time, what happened, who did it (customer, staff name, API key or the app) and the event hash. It also says when the report was made and what the audit chain check found at that moment. The events are attached inside the file as `events.json`. The report hash printed on the first page is the SHA-256 of that file.

## Who can download what

| Route | Who | What |
| --- | --- | --- |
| GET `/api/records/:id/pdf` | any staff member, or an API key | The signed copy |
| GET `/api/records/:id/audit.pdf` | any staff member, or an API key | The audit report |
| GET `/api/sign/:token/pdf` | the customer, with their signing link | Their own signed copy, until the link expires |

Every download writes a `copy.downloaded` event to the audit trail, with the record id, which file and whether staff or the customer downloaded it. An audit report download also holds the report hash.

The customer sees a Download my copy button on the done screen. The customer copy is never given out on a shop tablet (kiosk mode), so the next customer cannot open it there; the tablet tells them to ask a member of staff. A link that has expired, a link that was never signed, or a signing that was voided gives no copy.

Staff find Download signed copy and Download audit report in the proof box of a signed document.

## Known limits

- Letters outside the bundled font (for example Chinese, Japanese, Korean, Arabic or Hebrew) are printed without their accent marks where that gives a known letter, or as a question mark, and the copy says how many characters were changed. The attached `record.json` always holds the exact text. We're working on it.
- The shop logo is not printed yet. We're working on it, together with shop branding.
- Emailing the copy to the customer: see `docs/CONNECTORS.md`.
- The copy shows that the document was not changed after it was signed. It is not a qualified or certified electronic signature. See `docs/AUDIT.md`.

No PDF names a parts supplier. `test/supplier.test.js` and `test/pdf.test.js` check that.
