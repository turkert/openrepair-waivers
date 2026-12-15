# How long a signature counts, and returning customers

Many customers come back. You can tell the app how long a signed document counts, and the app tells staff when a returning customer already has a signed copy on file or should sign again.

The rule is yours to set. Nothing in the app says how long a signature should count where you are: that is your decision, and the template wording is a starting point, not legal advice.

## Set a rule per template

Open a template in Templates (managers and admins). Under **How long a signature counts** you can set any of these, alone or together:

| Setting | What it does |
|---|---|
| Counts for a number of days | A signature counts for this many days after it was signed, from 1 to 3650. Leave it empty for no time limit. |
| Ask again for signatures made before a date | A cut off date. Signatures made before the start of that day (UTC) need a new one, for example after you changed your terms. |
| Ask again when a new version is published | A signature on an older version of this template needs a new one. |

With nothing set, the app only shows when the customer last signed and leaves the decision to staff.

The rule is a shop setting on the template. It is not part of the text the customer signs, so you can change it without publishing a new version. Every change is written to the audit trail as `template.validity_set`, with the template and the new rule. Signed records are never changed: whether one still counts is worked out from the rule each time.

API: `PUT /api/templates/:id/validity` with `valid_days` (a number or null), `valid_from` (YYYY-MM-DD or null) and `resign_on_new_version` (true or false). Leave a key out to keep its value.

## Returning customers

On **New signing**, once you pick a document and type the customer's email or phone, the app looks for signed copies on file and shows one of these:

- The customer signed this document on a date, and it counts until a date under your rule. You may not need a new signature.
- The signed copy ran out, is from before your cut off date, or is on an older version. Ask the customer to sign again.
- The template has no rule: the app shows the last signed date and you decide.
- No signed copy on file.

It also lists the customer's other signed documents, so you can see at a glance what is on file. Each result shows the name on the signed record, with a link to it, so you can check it is the same person.

The record view of a signed document shows whether it still counts, and links to a newer signed copy of the same document for the same customer when there is one.

API: `GET /api/waivers/check?email=&phone=&template=` (any staff role). MCP: the `check_waiver` tool (read only).

### How customers are matched

Only by email or phone, never by name.

- Email: the same address, upper and lower case ignored.
- Phone: spaces, dashes, brackets, dots, slashes and the plus sign are taken out, and the last 9 digits are compared, so `+44 7700 900123` and `07700 900123` match. A number with fewer than 7 digits, or with letters in it, is not used.

Only signed documents count. Waiting, expired and void signings are left out. A match is a hint for staff, not proof of who someone is: check the name on the record.

Each signing keeps the matching keys next to the customer details. Signings made before this feature got their keys when the database was updated.

## What we're working on

- A list of signed documents that run out soon, so you can ask customers ahead of time.
- Prompts on the kiosk tablet and from an OpenRepairPOS ticket.
