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

## API

| Method and path | Lowest role | What it does |
| --- | --- | --- |
| GET /api/templates | tech | List templates. Add `?archived=1` to include archived ones |
| GET /api/templates/:id | tech | One template, by number or by its short name, with its active version and the list of versions |
| GET /api/templates/:id/versions/:version | tech | One version with its blocks and hash |
| POST /api/templates | manager | Create a template: `name`, `blocks`, optional `language` and `editor_note` |
| PUT /api/templates/:id | manager | Rename (`name`) or archive (`archived`) |
| POST /api/templates/:id/versions | manager | Publish a new version: `blocks`, optional `language` and `editor_note` |

The template editor screen: we're working on it.
