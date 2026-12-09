# Offline signing on a kiosk tablet

Shop internet drops. When it drops while a customer signs on a kiosk tablet, the signing keeps going on the tablet and is sent to the app when the connection is back. Nothing signed offline is lost, also when the tab is closed and opened again before the sync.

## What happens

1. When kiosk mode starts, the tablet keeps the kiosk and sign page files (a service worker, `public/sw.js`), so those screens still open without a connection. It never keeps anything from the API: no document, no customer detail and no link.
2. If the connection drops after the document is on screen, each point the customer ticks or initials is kept on the tablet with the tablet's own clock time.
3. When they sign, the whole signing (points, typed name, signature, the document fingerprint and the tablet times) is kept in the tablet's storage, and the customer sees: "This tablet has no internet connection right now, so your signed document is kept on it and will be sent to the shop as soon as the connection is back."
4. The kiosk screen sends waiting signings when the connection is back (`POST /api/sign/:token/sync`) and shows how many are waiting until then. A signing leaves the tablet's storage only once the app has it.
5. The app writes the steps it missed (consent and each point, with the tablet times), seals the record and writes `offline.synced`. The record says `"offline": true` and holds `offline_details`: the sync id, the tablet times of consent and signing, and the time the app received it. The staff app shows "Signed on a kiosk tablet while it had no connection, and synced later".

## Rules

- Only a kiosk signing can sync. A customer's own phone never keeps a signing offline: without a connection it says so and the customer tries again.
- The document must already be on screen. If the connection drops on the consent screen, the customer waits for it to come back.
- A sync is accepted once. The same sync again gets the same answer and writes nothing new.
- The sync is checked like an online signing: every required point, the typed name and the signature. A refused sync writes nothing.
- A sync whose document fingerprint does not match the signing, or that arrives after the signing was voided or its link expired, is not dropped. It is kept for review and listed in Settings, Export and health (`GET /api/offline-held`).
- Tablet times come from the tablet's clock and are stored as the tablet's times. The app's own receive time is stored beside them, so a wrong tablet clock is visible.
