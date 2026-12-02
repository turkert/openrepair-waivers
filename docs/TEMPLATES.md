# Templates

These templates are a starting point, not legal advice. Laws differ by place. Have a lawyer in your area review your documents before you use them.

## Starter templates

Six templates load the first time the app starts. You can change every word of them.

| Template | What it covers |
| --- | --- |
| Repair terms | Owner permission, the estimate and approval for extra cost, inspection fee, damage that was there before, the risk of opening a damaged device, water resistance, time estimate, payment, warranty, how to raise a problem |
| Data loss consent | Backup answer, data loss risk, how the passcode is used, privacy of data on the device, account lock, SIM and memory cards |
| Liquid damage disclaimer | Why liquid damage is unpredictable, later faults, a device that stops working during cleaning, the cleaning fee, the warranty for liquid damage |
| Abandoned device terms | How the shop contacts the customer, the number of days before a device counts as unclaimed, storage fee, what happens to an unclaimed device |
| Parts quality acknowledgement | The part grade used, how non original parts can differ, part messages on some devices, parts brought by the customer, warranty on parts and labor |
| Collection sign-off | Device received back, functions tested, items returned, warranty terms given, amount paid |

Every price, number of days and warranty term is a blank field. The app suggests no values. Fill them in before you use a template.

## How a template is built

A template is a list of blocks:

| Block | What the customer sees |
| --- | --- |
| heading | A section title |
| paragraph | Plain text |
| clause | Text with a tick box or an initials box. A required clause must be marked before the customer can sign |
| field | A value. Shop fields are set once in the template (for example a fee). Staff fields are filled for each signing (for example the part grade). Customer fields are typed on the sign page |
| signature | The signature and the typed name. One per template |

Text is plain text. Links, HTML and markdown are refused. These placeholders can be used in any text:

`{{shop.name}}`, `{{customer.name}}`, `{{device.make}}`, `{{device.model}}`, `{{device.serial}}`, `{{ticket.number}}`, `{{date}}`, and `{{field.<id>}}` for a field in the same template.

An unknown placeholder stops the save, so a typo never reaches a customer.

## Versions

Saving a change publishes a new version. A published version is never changed, and older signings keep pointing at the version the customer saw. Each version has a SHA-256 hash of its canonical JSON, so a signed record names exactly which wording was shown.

An editor note is for staff only. It is shown in the editor and never reaches the customer or the signed record.

## The parts link

The template editor shows a parts link beside the parts quality acknowledgement template. It opens the Parts4Cells catalog, the built-in parts supplier, for staff. It is not part of the template, and supplier names or links can never be put inside the text a customer signs.

## The template editor

Open Templates and pick a template, or press New template. Managers and admins can edit; techs see what customers will read.

- Add a block from the menu beside the editor: Heading, Paragraph, Numbered point (a clause with a tick box or initials), Shop field and Signature. A field can be filled in by the shop once, by staff for each signing, or by the customer on the sign page.
- Move blocks up or down, or remove them. Under each text box, Insert a field adds a placeholder from the list, so a typo never reaches a customer.
- A shop field with no value shows: "Fill in your own prices, periods and terms. The starter text leaves them blank on purpose."
- Note for staff. Never shown to customers. It is the editor note described above.
- Preview as customer shows the document as the sign page lays it out, with placeholders in square brackets, and runs every save rule.
- Save draft keeps your work as a draft. A draft can be unfinished, for example with no Signature block yet. Customers keep getting the published version until you publish. Leaving the editor with changes saves them as the draft too. Discard the draft to go back to the published version.
- Publish new version runs every save rule, then asks: "Publish version N? New signings will use it. Documents already signed keep the version they were signed with." Publishing removes the draft.

A draft is staff only: it is never hashed, never signed, never shown on the sign page and never written to a record. Saving a draft writes no audit event; publishing writes `template.published` as before.

The save errors are worded for the editor:

| Problem | What the editor says |
| --- | --- |
| No signature block | Add a Signature block before you publish. |
| Unknown placeholder | {{name}} is not a known field. Check the spelling or pick a field from the list. |
| A parts4cells.com link in the text | This document contains a parts4cells.com link. Supplier links are kept out of documents customers sign. Remove the link and publish again. |

## API

| Method and path | Lowest role | What it does |
| --- | --- | --- |
| GET /api/templates | tech | List templates. Add `?archived=1` to include archived ones |
| GET /api/templates/:id | tech | One template, by number or by its short name, with its active version and the list of versions |
| GET /api/templates/:id/versions/:version | tech | One version with its blocks and hash |
| POST /api/templates | manager | Create a template: `name`, `blocks`, optional `language` and `editor_note` |
| PUT /api/templates/:id | manager | Rename (`name`) or archive (`archived`) |
| POST /api/templates/:id/versions | manager | Publish a new version: `blocks`, optional `language` and `editor_note`. Removes the draft |
| POST /api/templates/check | manager | Run every save rule on `blocks` and `editor_note` without saving. Answers `ok` with the blocks in normal form, or the error |
| GET /api/templates/:id/draft | manager | The draft, or `null` |
| PUT /api/templates/:id/draft | manager | Save the draft: `blocks`, optional `language` and `editor_note`. Checked for shape and size only (at most 200 blocks, 256 KB) |
| DELETE /api/templates/:id/draft | manager | Discard the draft |

GET /api/templates and GET /api/templates/:id also say whether a draft is waiting (`draft_saved_at`, `draft`).
