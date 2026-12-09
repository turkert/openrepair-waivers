# The audit trail

Every step that matters is written as one event: a template version published, a staff account or API key created or changed, and (as the signing features arrive) a link sent, a document opened, consent given, a clause marked, a signature captured and a record sealed. Events live in the `events` table of the shop's own database. Nothing about them is sent anywhere.

## What one event holds

| Column | Meaning |
| --- | --- |
| seq | 1, 2, 3 and so on, with no gaps |
| type | One name from the fixed list in `src/audit.js` |
| at | Time in UTC, ISO format |
| signing_id | The signing it belongs to, or empty |
| actor | `user:<id>`, `key:<id>`, `customer` or `system` |
| ip, user_agent | Where the request came from, kept until the shop blanks them |
| client_salt, client_digest | A random salt and the SHA-256 of the salt plus the IP address and user agent |
| data | Details as canonical JSON. Ids, versions and hashes only: never a name, email, phone or password |
| prev_hash | The hash of the event before, or 64 zeros for event 1 |
| hash | See below |

## How the chain works

```
hash = SHA-256( prev_hash + canonical JSON of { seq, type, at, signing_id, actor, client, data } )
```

`client` is the digest, not the raw address. Canonical JSON is described in `src/canonical.js`: keys sorted by code point, no spaces, text in Unicode NFC, whole numbers only.

Because each hash covers the one before it, changing any event changes every hash after it. The app also keeps the newest event number and hash (the head) apart from the table, so events cut from the end are found too. Two database triggers refuse any change to an event other than blanking the IP address, user agent and salt, and refuse any delete.

## Checking it

- `GET /api/events/verify` (manager or admin) walks the whole chain and answers `ok`, the length, the head hash, and on a problem the first bad event number and what is wrong: changed, missing, broken link, client details changed or head mismatch. Add `?from=<n>` to check from event n onwards.
- `GET /health` reports `audit: ok` or `problem`. It checks only the events added since its last good walk plus the head, so it stays fast on a large shop. Run the full walk from time to time.
- `GET /api/events` lists events, 100 at a time (up to 500 with `limit`), filtered by `signing_id`, `type` or `after`. You can recompute every hash yourself from this list with the formula above.

## Blanking IP addresses and user agents

`POST /api/events/trim` with `{ "before": "2026-01-31" }` (admin only) blanks the IP address, user agent and salt on every event before that time and writes a `privacy.trimmed` event with the cut off and the count. The digest stays in place, so every hash still checks. Without the salt the digest cannot be used to guess the address. Settings, Shop, Blank IP addresses and browser details after (days) does this every day for events older than the number of days set.

## What it proves, and what it does not

The shop owns its database. Someone with full access to it could rewrite the whole chain from the first changed event onwards. So the chain shows that records were not changed by accident or by a casual edit, and that the record a customer holds matches what is stored: the customer's signed copy carries the record hash and acts as an outside witness.

It is not a qualified or certified electronic signature, and nothing in this project claims that a record meets the rules of any place. A trusted timestamp from a provider the shop picks, and a daily export of the head hash, are planned to make later rewrites easier to spot. We're working on them.
