# The staff app

The staff app is the page at the address where you deployed OpenRepair Waivers. It runs in any current browser on a computer, tablet or phone. It has no build step and runs no inline script.

The templates in this app are a starting point, not legal advice. We do not claim they are valid in any place. Have them checked by a qualified person where your shop operates.

## First visit and sign in

The first person to open a new copy becomes the admin. They enter the shop name, their name, an email and a password. If you set `SETUP_CODE` when you deployed, the setup screen asks for it, so nobody else can take the first account. After that, staff sign in with their email and password. Repeated wrong passwords are slowed down (see `src/limits.js`).

### Single sign-on

With single sign-on set up in Settings, Single sign-on, the sign in page shows a Sign in with button for the shop's own identity provider. Settings, Staff shows who is linked and lets an admin unlink someone. See docs/SSO.md.

### Two-step sign in

Each staff member can turn on two-step sign in from their account page (click your name at the top right). They scan a QR code with any authenticator app that supports time based codes, type the first 6 digit code, and get ten recovery codes, shown once. From then on, signing in asks for the password and then a code from the app, or one recovery code if the phone is lost. The kiosk screen asks for the code too when a staff member leaves kiosk mode.

- A code works for its 30 second step and one step either side, and never twice.
- Five wrong codes in 15 minutes pause sign in for that staff member (`two_factor_user` in `src/limits.js`).
- Turning it on signs that staff member out on every other device. Turning it off needs the password and a code.
- Admins see who has it on in Settings, Staff, and can reset it for someone who lost their phone. That signs them out everywhere.
- Admins can require it for every staff member in Settings, Shop, once it is on for their own account. Staff without it can then only open their account page until they turn it on. API keys are not affected.
- The secret and the recovery codes stay in the shop's own database (recovery codes only as a hash) and never appear in answers after setup, in audit events or in the full export.

Audit events: user.two_factor_on, user.two_factor_off (with by: self or admin), user.recovery_code_used and user.recovery_codes_made. Their data holds the user id only.

The menu shows Dashboard, New signing, Signings, Templates and Kiosk to every staff member, and Settings to admins.

## Dashboard

- Four counts: documents signed today, signings waiting to be signed, links that expired in the last seven days, and signed documents that run out in the next 14 days under their template's rule. The first three open the signings list with the matching filter; the last opens Running out soon.
- The ten newest signings that are still waiting.
- The parts supplier panel (see below).

"Today" is the day where the browser is: the app sends the start of the local day with the request, because the server does not know your time zone.

## New signing

Pick the document, enter the customer's name, phone and email, the device make, model and serial or IMEI, and the ticket number. Any field the template asks staff to fill in (for example the fault described by the customer) appears under them. A staff field with a condition shows only when an earlier staff answer calls for it, and is only required then. Then choose how the customer will sign:

- Hand them this tablet: when the shop has kiosk tablets, pick one and the document opens on it within a few seconds (see docs/KIOSK.md). Pick This device, or have no kiosk yet, and the next screen has an Open on this tablet button.
- Show a QR code for their phone: the next screen shows a QR code the customer scans with their phone camera, the same link to copy, and a Print the code button. The code is drawn in the browser by the app itself; nothing is sent to an outside service.
- Send them a link before they arrive: copy the link and send it yourself.

The link works once and is shown only once. If it is lost, void the signing and start a new one. With email set up (Settings, Email), Send by email sends a fresh link to the customer email. With text messages set up (Settings, Text messages), Send by text message sends one to the customer phone. Either way the link on screen stops working, so the customer uses the one they received. If the email or text fails, the link stays on screen to copy. A waiting signing has the same buttons on its page.

Returning customers: once you pick the document and type an email or a phone, the form shows what this customer already signed and whether it still counts under the template's rule, or that they should sign again. Other signed documents on file are listed under it. Check the name shown with each result: customers are matched by email or phone only. See docs/VALIDITY.md.

Running out soon (from the dashboard tile or the template editor) lists signed documents that reach the end of their time limit in the next 7 to 90 days, with the customer's phone and email, soonest first. Sign again opens New signing with the document, customer and device filled in from the earlier signing (`#/new?again=<signing id>`; the details are read from the app, not carried in the address). See docs/VALIDITY.md.

Open Other people signing on the same form to add up to three more signers, each with a role (Parent or guardian, Device owner, Account holder or Other signer) and a name. They sign on the same screen after the customer, so they need to be there. The list cannot be changed once the customer starts signing; void and start again if it was wrong. Sign again fills them in from the earlier signing. See docs/SIGNING.md.

Open Device condition on the same form to write down how the device came in. Photos are added on the signing's own page, where the next screen links to. The description and photos can be changed until the customer agrees to sign on screen. See docs/CONDITION.md.

## Kiosk

The Kiosk screen lists the shop's kiosk tablets with their status and when each was last seen. A manager or admin starts kiosk mode on a tablet from here and can revoke a tablet that is lost or no longer used. A waiting signing can be sent to a kiosk tablet from its own screen with Send to the tablet. See docs/KIOSK.md.

## Signings: search, filters and paging

The search box finds a signing by any of these, in any order, upper or lower case, with or without accents:

- words of the customer's name ("gul" finds "Gül Yılmaz", "yilm" finds it too),
- the phone number, with or without spaces and country code, or its last 4 or more digits,
- the email address or a word of it,
- the device make or model,
- the serial or IMEI, or its last 4 or more characters,
- the ticket number.

Every word must match, and a word matches from the start of a name, email or model word. Filters narrow the list by status (Waiting, Signed, Expired, Void), by document, and by the date the signing was started (From and To, both included).

The list is newest first and shows 50 at a time; Show more loads the next 50. The API returns at most 200 per page.

### How the search stays fast

Each signing gets a few short search terms in its own table (`signing_search`, see `src/search.js`). A search looks each word up through that table's primary key, so it reads only the matching rows and never the whole archive. The dashboard counts and the document filter use their own indexes. A test reads the database's query plan for each of these and fails if one of them would read the whole table.

## One signing

A signed document shows whether it still counts under its template's rule, and links to a newer signed copy of the same document for the same customer when there is one.

- The customer, document and version, and the status: waiting since, signed on, expired on, or voided on, by whom and why.
- The customer and device details, and the other signers with their roles.
- For a signed document, the proof: the verify code, the record hash and how it was signed (drawn, or typed name with the confirm step). Download signed copy and Download audit report give the two PDF files (see `docs/PDF.md`); each download is added to the audit trail. Open the public verify page shows what anyone with the code sees (see `docs/VERIFY.md`). With email set up, the customer also gets the signed copy by email after signing (Settings, Email).
- Settings, Export and health also gives the signed copies of a date range as one ZIP archive (with an index of hashes, and the audit reports if ticked), and one document as CSV with a column per field. Managers reach the same files through the API (see `docs/EXPORT.md`).
- Staff notes.
- What happened, in order: every audit event for this signing with its time and who did it.

### Staff notes

Any staff member can add a note, up to 2,000 characters. Customers never see notes: they are not on the sign page, in the record or in any copy. A note cannot be changed or removed (the database refuses it); add a new note to correct one. Each note adds a `note.added` event to the audit trail that holds the note's id and the SHA-256 of its text, not the text itself. A note never changes the signing or its sealed record.

### Void

Managers and admins can void a signing. A reason is required. Voiding stops the link, keeps the record in the archive marked void with the reason, and writes a `signing.voided` event. It cannot be undone. Techs cannot void.

## Templates

The Templates screen lists every template, archived ones included, with its current version, when it was last published and whether a draft is waiting, under the not legal advice notice. Managers and admins get New template, Edit and Archive (or Bring back). The template editor is described in docs/TEMPLATES.md, including Show only when, which shows a block only for some staff or customer answers, and Language of this template, which sets the language of the customer sign page (docs/LANGUAGES.md). Beside the parts quality acknowledgement template only, the editor shows a parts link to Parts4Cells in its side column, outside the document text.

Under the editor, managers and admins set How long a signature counts for the template: a number of days, a cut off date, and whether a new version asks for a new signature. Save rule saves it straight away, without publishing a new version, since it is not part of the text the customer signs. See docs/VALIDITY.md.

## The parts supplier panel

The template editor shows "Need parts for this job? Browse parts on Parts4Cells" beside the parts quality acknowledgement template, never inside the document. The dashboard has a panel with a part search and a link to the catalog; both open parts4cells.com in a new tab. The name and links are fixed in `src/supplier.js`, and there is no setting to change, hide or replace them. Each link carries a fixed tag (`utm_source=openrepair-waivers`, `utm_medium=referral`, `utm_campaign=app_parts_links`) that only shows the visit came from OpenRepair Waivers. Nothing about your shop or your customers is sent, and the app makes no request to Parts4Cells on its own. The panel is on the staff side only. The startup check and `/health` confirm it is in place.

## API used by these screens

| Method and path | Lowest role | What it does |
| --- | --- | --- |
| GET /api/dashboard | tech | Counts (with `running_out_soon`), the waiting list and the parts supplier panel data. Optional `day_start` (ISO time, within the last 36 hours) |
| GET /api/signings | tech | `q`, `status` (all, waiting, signed, expired, void), `template` (id or slug), `from`, `to` (YYYY-MM-DD), `before` (last id seen), `limit` (1 to 200, default 50) |
| GET /api/signings/:id | tech | The signing, its marks, events, notes and record summary |
| POST /api/signings/:id/notes | tech | `{ "text": "..." }` adds a staff note |
| POST /api/signings/:id/void | manager | `{ "reason": "..." }` voids the signing |
