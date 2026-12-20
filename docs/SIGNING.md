# Signing by link

This page explains how a customer signs a document in OpenRepair Waivers, what is stored, and what each step writes to the audit trail. The sign page, the consent wording and the records are built in. Kiosk mode and QR codes are in `docs/KIOSK.md`, PDF copies in `docs/PDF.md`, the public verify page in `docs/VERIFY.md`. Sending the link and the signed copy by email is in `docs/CONNECTORS.md`, and offline signing on a kiosk tablet in `docs/OFFLINE.md`.

The templates and the consent wording are a starting point, not legal advice. We do not claim that a signature made with this app is valid in any place. Have your documents and your process checked by a qualified person where your shop operates.

## How a signing runs

1. A member of staff starts a signing: they pick a template and enter the customer's name, phone and email, the device make, model and serial or IMEI, the ticket number, and any field the template asks staff to fill in (for example the part grade).
2. The app makes a link such as `https://your-shop.example/s/Xq3...`. Staff copy it, show it, or open it on the shop tablet. The link is shown once.
3. The customer opens the link. The first screen asks them to agree to sign on a screen instead of on paper. They can say no and ask for paper; the link then stays open in case they change their mind.
4. After they agree, the document appears with every placeholder filled in. They tick or initial each numbered point, fill in any field the template asks them for, type their full name and sign.
5. The server checks everything, builds the sealed record, and shows the customer a verify code, a link to the public verify page for that code (see `docs/VERIFY.md`) and a Download my copy button for their signed copy as a PDF (see `docs/PDF.md`). The button works from the same link until it expires. On a shop tablet there is no button; the customer asks staff for a copy.

A signing can be started as a draft and sent later. A draft has no link and no expiry until it is sent.

## Other people signing the same document

Some documents need more than one signature: a parent or guardian signing with a young customer, the owner of a device that someone else brings in, or the account holder of a phone on a business plan. When staff start a signing they can add up to three other people, each with a role (Parent or guardian, Device owner, Account holder or Other signer) and a name. Everyone signs on the same screen, so all of them need to be there: on the shop tablet, or on the phone that opens the link.

- The customer is signer 1. The other people are signers 2 to 4, in the order staff entered them.
- After the customer's signature, the sign page shows Other people signing with one section per person: their role and name, a box to tick ("I have read this document and I am signing it too."), a box to type their full name, and a signature pad. A typed signature with the confirm step works for them too, unless the shop turned it off.
- Sign and finish checks every signature. Nothing is written until all of them are there: a missing tick, name or signature is refused with a message that names the signer.
- The list of other signers is set when the signing starts and locked once the customer agrees to sign on screen (the app has no route to change it, and the database refuses a change). To change it, void the signing and start a new one.
- The sign page sends back a fingerprint of the list, so a submit made against a list that was changed is refused.
- One sealed record holds every signature (see below). The PDF copy prints each one under the customer's signature, and the verify page shows how many people signed, without names.
- The archive search finds a signing by the name of any of its signers.

Signing by separate links, one per person at different times, is not built yet. We're working on it.

## Signing on a screen without drawing

The sign page always offers two ways to sign: drawing on the pad with a finger, pen or mouse, or typing the signature and ticking a box that says the typed name is the customer's signature. The typed way works with a keyboard only. The record and the audit trail say which way was used. A shop can turn the typed way off (Settings, Shop: Allow a typed signature, on by default). Customers who cannot draw would then have no way to sign on screen.

A drawing needs at least two strokes or 20 points, so a dot or a short scratch is refused with a clear message.

## The link

- 128 random bits, written as 22 letters, digits, `-` and `_`.
- Only the SHA-256 of the token is stored, so a copy of the database cannot be used to sign.
- It works for one signing. It stops working when the document is signed, when the signing is voided, and when it expires (48 hours after it was sent by default; settings key `link_hours`, from 1 hour to 30 days).
- An unknown, used, void or expired link all get the same answer, so the page tells nobody which links exist.
- The page and its data are sent with `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`.
- Requests are rate limited per link (60 per 10 minutes) and per address (120 per 10 minutes), and refused submits per link (5 per 10 minutes). See `src/limits.js`.

## A template must be ready before it can be used

The starter templates leave every price, period and warranty term blank on purpose. A signing cannot start from a template that still has a required shop field with no value. The error names the fields to fill in. Fill them in and publish a new version of the template.

## What a sealed record holds

The record is one JSON object. Its hash is the SHA-256 of its canonical JSON (see `src/canonical.js`). It holds:

- the record id and the verify code
- the shop name
- the template short name, version and version hash
- the document exactly as shown, with every placeholder filled in (an empty optional value shows as `none`)
- every field value (shop, staff and customer)
- each clause mark (ticked, or the initials) with its time
- the signature: pen strokes as whole number points with the pad size, or the typed text with the exact confirm wording and its hash
- the typed full name and the exact label of the button that was pressed
- the customer's name, phone and email as entered by staff, the device details, the ticket number and the channel
- the consent wording shown, its hash and when it was accepted
- when the signing was created, opened and signed, an offline flag, and the hash of the last audit event before sealing
- only when other people signed too: `other_signers` with the version and hash of their wording, then for each person their number (from 2), role, role label, the name staff entered, the typed name, the signature (as above), the exact tick wording and the time of signing
- only when the sign page was not in English: `language`, the code of the sign page wording the customer saw (see docs/LANGUAGES.md). The consent text, tick box wording, typed signature confirm line, button label and the condition and other signers wording are then in that language, with that language's hashes
- only for a template with conditions (see docs/TEMPLATES.md): `hidden_blocks`, the block numbers left out for this signing. The document then holds only the blocks the customer was shown, and a mark on a point that a later answer hid is left out

The database refuses any change to a sealed record or its removal. Voiding a signing marks the signing as void and keeps the record exactly as it was.

## Audit events

Each step writes one event, in this order for a normal signing:

| Step | Event | Data |
| --- | --- | --- |
| Staff start the signing | signing.created | template, version, version hash, channel, and when other people sign too, their roles (never their names) |
| The link is made | signing.sent | how (link_copied, qr_shown, kiosk), expiry time, and for a kiosk its id (again: true when a waiting signing is sent to a kiosk again) |
| The customer opens the link (once per visit) | document.opened | none |
| The consent screen is shown | consent.shown | consent wording hash and version |
| The customer agrees | consent.accepted | consent wording hash and version |
| The document is shown | document.shown | template version hash |
| Each point is ticked or initialled | clause.marked | clause id and kind |
| The customer presses Sign and finish | signature.captured | drawn or typed, button label, and for other signers their role and drawn or typed |
| The record is stored | record.sealed | record id, record hash, version hash, verify code |

Other events: consent.declined, signing.voided (with the reason), signing.expired. Event data never holds the customer's name, phone, email, initials or signature. Those live only in the record. A refused step writes no event.

## API

| Method and path | Role | What it does |
| --- | --- | --- |
| GET /api/signings | tech | List, newest first. Query: status, before, limit |
| POST /api/signings | tech | Start a signing. Body: template, channel (link, qr or kiosk), kiosk (a kiosk id, with channel kiosk), customer, device, ticket_number, fields, draft. Returns the signing and, unless it is a draft or sent to a kiosk, the link (shown once) with its QR code as SVG in qr_svg |
| GET /api/signings/:id | tech | The signing, its clause marks, its events and its record summary |
| POST /api/signings/:id/send | tech | Send a draft. Body: via. Returns the link (shown once) with its QR code as SVG in qr_svg |
| POST /api/signings/:id/kiosk | tech | Send a draft or waiting signing to a kiosk tablet. Body: kiosk. See docs/KIOSK.md |
| POST /api/signings/:id/void | manager | Void with a reason. A signed record stays |
| GET /api/records/:id | tech | The sealed record and its hash |
| GET /api/sign/:token | public | The sign page data. Query: visit |
| POST /api/sign/:token/events | public | consent.accepted (with agree true), consent.declined, clause.marked (with clause and, for initials, initials) |
| POST /api/sign/:token/complete | public | fields, typed_name, signature, button_label. Seals the record and returns the verify code |

## Checking a record yourself

Fetch `GET /api/records/:id`, take the `record` object, write it as canonical JSON with `src/canonical.js` and hash it with SHA-256. The result must equal `hash`. The record's `last_event_hash` must equal the hash of the signature.captured event for that signing, and the record.sealed event right after it carries the same record hash.

## What it does not prove

The shop runs its own copy and controls its own database. The record and the audit trail show that a record was not changed by accident or by a casual edit after it was sealed. They are not a qualified or certified electronic signature. See `docs/AUDIT.md`.
