# Kiosk mode and QR codes

A shop tablet can be a kiosk: it shows only the signing screens, and staff send documents to it from the counter. A customer can also sign on their own phone by scanning a QR code.

The templates in this app are a starting point, not legal advice. We do not claim they are valid in any place. Have them checked by a qualified person where your shop operates.

## Start kiosk mode on a tablet

1. On the tablet, open the staff app and sign in as a manager or admin.
2. Open Kiosk, give the tablet a name (for example Front counter) and press Start kiosk on this tablet.
3. The tablet signs you out and shows the welcome screen: "Welcome to your shop name. A member of staff will start your document."

The tablet now holds a kiosk key, kept in that browser only. It holds no staff session, so a customer cannot reach the staff app from it. The kiosk key is shown to nobody and the app stores only its SHA-256.

Browsers cannot lock a tablet on their own. Turn on screen pinning (Android) or Guided Access (iPad) so customers stay on the signing screens. The kiosk asks the browser to keep the screen on where the browser allows it.

## Send a document to the tablet

On New signing, choose Hand them this tablet and pick the kiosk. Within a few seconds the document opens on the tablet. A waiting signing can also be sent to a tablet later, from its own screen, with Send to the tablet. That is useful when a customer walked away and comes back, or when the tablet was restarted.

How it works:

- The app keeps a short queue per kiosk with the signing id only. It never stores a usable link token.
- The tablet asks the app every 5 seconds whether something is waiting. When it is, the app makes a fresh link token for that signing and gives it to the tablet once. Any older link for the same signing stops working at that moment.
- Kiosk requests return no customer details. The customer's details are shown only by the sign page, for the one signing in progress.
- A signing that was voided, signed or has expired is never handed to a tablet.

## Back to the welcome screen

The sign page on a kiosk goes back to the welcome screen:

- 20 seconds after the customer signs ("Please hand the tablet back to a member of staff. This screen clears in 20 seconds."),
- 20 seconds after the customer asks for a paper copy instead, or opens a link that can no longer be used,
- after 5 minutes with nobody touching the screen.

The page is replaced, not hidden, so the next customer cannot go back to it. What the customer already did (consent, ticked points) stays saved on the server, and staff can send the signing to the tablet again.

## Leave kiosk mode

Tap the top right corner of the welcome screen three times within three seconds (with a keyboard, focus the corner button and press Enter once). Sign in with a staff account. The tablet stops being a kiosk, its kiosk key no longer works, and you are signed in to the staff app on it. A wrong password counts towards the normal login limits.

A manager can also revoke a tablet from the Kiosk screen, for example when it is lost. It stops at once and anything waiting for it is removed from its queue.

## QR codes

On New signing, choose Show a QR code for their phone. The next screen shows the code, the same link to copy, and a Print the code button. The customer scans the code with their phone camera and signs on their phone. The link works once and expires like any other signing link.

The code is drawn by `public/qr.js`, a QR code writer that is part of this project: byte mode, error correction level M, no library and no outside service. The REST API returns the same code as an SVG image in `qr_svg` with every link, so your own tools can print or show it.

## Not built yet

- Signing on the tablet without internet works once the document is on screen: see `docs/OFFLINE.md`. The tablet shows a notice while the connection is down and how many signings wait to be sent.
- Renaming a kiosk tablet. Revoke it and start kiosk mode again with the new name.

## API

| Method and path | Who | What it does |
| --- | --- | --- |
| GET /api/kiosks | tech | List kiosk tablets: name, status, last seen. Never the key |
| POST /api/kiosks | manager | Add a kiosk. Body: name, this_device. Returns the kiosk key once. this_device: true also signs you out of this browser |
| DELETE /api/kiosks/:id | manager | Revoke a kiosk |
| POST /api/signings/:id/kiosk | tech | Send a draft or waiting signing to a kiosk. Body: kiosk |
| GET /api/kiosk/me | kiosk key | The kiosk's name, the shop name and the welcome wording |
| GET /api/kiosk/next | kiosk key | A fresh link token for the next waiting signing, or token null |
| POST /api/kiosk/leave | kiosk key | Body: email, password. Revokes this kiosk and signs the staff member in |

Kiosk routes take the header `Authorization: Kiosk orwk_...`. A staff cookie or an API key is not accepted there, and a kiosk key is not accepted anywhere else.

Audit events: kiosk.added and kiosk.revoked (with how: staff or left), and signing.sent with via kiosk and the kiosk id. Rate limits: kiosk_token (300 requests per kiosk per 10 minutes) and kiosk_ip (600 per address per 10 minutes), both in `src/limits.js`.
