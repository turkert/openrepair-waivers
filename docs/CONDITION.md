# Device condition record

Staff write down how a device came in, before any work starts, and the customer checks it before signing. The description and the photos go into the sealed record, so later nobody has to argue about whether a crack was there before the repair.

## What staff write down

- **Turns on**: Yes, No or Not checked.
- **Visible damage**, by area, each with an optional short note (up to 200 characters): screen, back glass or cover, frame or edges, camera lens, buttons, charging port, speaker or microphone openings, signs of liquid contact, other. Other needs a note. Leave every area unticked for none seen.
- **Could not be checked before the repair**: touch screen, display, face or fingerprint unlock, cameras, speakers, microphone, charging, Wi-Fi and Bluetooth, calls and mobile data, buttons, sensors. Useful when the device does not turn on.
- **Notes about the condition**, up to 1000 characters. The customer sees these notes. Keep private remarks in staff notes, which customers never see.
- **Photos**, up to 8 per signing. The staff app turns each photo into a JPEG of at most 1600 pixels on the long side and 600 KB before it uploads it, in the browser. Nothing is sent anywhere but your own app.

Staff fill it in on New signing (open Device condition) or on the signing's own page, where photos are added. All of it can be changed, cleared or removed until the customer agrees to sign on screen. From then on it is locked: the app and the database both refuse a change. Add a staff note for anything you notice later.

## What the customer sees

After the consent step, the document opens with a section called Your device as it came in: every value above in plain words, the notes and the photos. Under it is one box: "I have checked this description of my device as it came in." The customer cannot sign until it is ticked. If staff changed the description while the page was open, signing is refused and the customer is asked to reload and check again.

The wording of this section is part of the app (CONDITION in `src/sign-wording.js`) and its hash goes into the record, the same way as the consent text. It states facts only. It is not legal advice and makes no claim about what any law requires.

## What goes into the sealed record

Only when staff wrote something down or added a photo, the record gets a `condition` section:

```json
{
  "wording_version": 1, "wording_hash": "...",
  "power_on": "yes", "power_on_label": "Yes",
  "damage": [{ "area": "screen", "label": "Screen", "note": "Crack from the top left corner" }],
  "untested": [{ "id": "cameras", "label": "Cameras" }],
  "notes": "Screen protector left on.",
  "photos": [{ "sha256": "...", "type": "image/jpeg", "width": 1600, "height": 1200, "bytes": 245112 }],
  "ack": "I have checked this description of my device as it came in."
}
```

The photos themselves are not inside the record. Each one is named by its SHA-256, so a photo the shop shows later can be checked against the record: if one pixel changed, the hash would not match. Records without a condition keep exactly the shape they had before.

The signed PDF copy prints the section, with the SHA-256 of each photo. The `signature.captured` event notes `condition_acknowledged: true`.

## Audit events

- `condition.recorded`: the power result, the damaged areas, how many functions were not checked, whether there are notes, and a hash of the whole description. Never the note text. `cleared: true` when staff cleared it.
- `photo.added` and `photo.removed`: the photo id, its SHA-256 and its size. Never the image.

## API

- `POST /api/signings` takes `condition` with `power_on`, `damage` (a list of areas, or of `{ area, note }`), `untested` and `notes`.
- `PUT /api/signings/:id/condition` sets it; `{ "condition": null }` clears it.
- `POST /api/signings/:id/photos` with a JPEG file as the request body (`Content-Type: image/jpeg`).
- `GET /api/signings/:id/photos/:photo` and `DELETE /api/signings/:id/photos/:photo`.
- `GET /api/signings/:id` returns `signing.condition` with the values, the photo list without the image bytes, and `locked`.

A change after the customer agreed to sign on screen gets 409.

## Export and storage

Photos are kept in the shop's own database (the Durable Object on Cloudflare, the SQLite file on your own machine), as base64 text in `condition_photos`. The full JSON export includes them, and `npm run check-export` checks that each photo still has its SHA-256. Keeping photos in an R2 bucket instead, for shops with many photos, is something we're working on, and so is printing the photos inside the PDF copy.
