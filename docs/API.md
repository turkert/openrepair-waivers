# REST API reference

Everything the staff app does goes through this JSON API. Send JSON, get JSON back. Errors come back as `{ "error": "..." }` with a status code.

## Signing in

- **The staff app** uses a session cookie (`orw_session`), set by `POST /api/login` or `POST /api/setup`.
- **Scripts and integrations** send `Authorization: Bearer orw_...` with an API key from Settings, API keys and MCP. A key acts as a manager. A read only key acts as a tech and can only use `GET` routes.
- **A kiosk tablet** sends `Authorization: Kiosk orwk_...` with its kiosk key (see `docs/KIOSK.md`).
- **Public routes** need nothing. They are the customer sign page and the public verify page.

Role is the lowest role allowed: tech, then manager, then admin. Each API key is rate limited (300 requests a minute by default, `api_key` in `src/limits.js`). A refused request gets 429 with a `Retry-After` header.

The MCP server for ChatGPT, Claude and other assistants is at `/mcp`. See `docs/MCP.md`.

The table below is checked by `test/api-docs.test.js`: a route in the code that is missing here, or a row here with no route, fails the build.

## Routes

| Route | Role | What it does |
|---|---|---|
| `GET /api/status` | public | Whether setup is needed, the shop name, the app version, whether email and text messages are set up, and whether single sign-on is on (with its button name) |
| `POST /api/setup` | public | First run: create the shop and its admin account (with `setup_code` when SETUP_CODE is set) |
| `POST /api/login` | public | Sign in with `email` and `password`. With two-step sign in on, the answer is `two_factor_required` and a 5 minute `ticket` instead of a session |
| `POST /api/logout` | tech | Sign out and end the session |
| `POST /api/login/two-factor` | public | Second sign in step: `ticket` from `POST /api/login` and `code` (6 digits, or a recovery code) |
| `GET /api/me` | tech | The signed in staff member or key |
| `GET /api/me/two-factor` | tech | Whether two-step sign in is on for you, recovery codes left, and whether the shop requires it |
| `POST /api/me/two-factor/start` | tech | Start two-step sign in: returns a new `secret` and `otpauth_uri` for your authenticator app |
| `POST /api/me/two-factor/confirm` | tech | Finish setup with the first `code`: returns 10 recovery codes, shown once |
| `POST /api/me/two-factor/disable` | tech | Turn two-step sign in off: `password` and `code` |
| `POST /api/me/two-factor/recovery-codes` | tech | New recovery codes with a current `code`; the old ones stop working |
| `GET /api/dashboard` | tech | Counts, the waiting list and the parts supplier panel data |
| `GET /api/users` | tech | Staff accounts |
| `POST /api/users` | admin | Add a staff account: `name`, `email`, `password`, `role` |
| `PUT /api/users/:id` | admin | Change a staff account: `name`, `email`, `password`, `role`, `active` |
| `POST /api/users/:id/two-factor/reset` | admin | Turn off two-step sign in for another staff member who lost their phone |
| `GET /api/sso/start` | public | Single sign-on, step 1: sends the browser to the shop's identity provider (see docs/SSO.md) |
| `GET /api/sso/callback` | public | Single sign-on, step 2: the provider sends the browser back here; signs the staff member in and goes to the staff app |
| `GET /api/sso/check` | admin | Reads the identity provider's configuration and signing keys and says what it found |
| `POST /api/users/:id/sso/unlink` | admin | Unlink a staff member's single sign-on account; the next single sign-on links again by verified email |
| `GET /api/api-keys` | admin | API keys (never the key itself) |
| `POST /api/api-keys` | admin | Create a key: `name`, `read_only`. The key is returned once |
| `DELETE /api/api-keys/:id` | admin | Revoke a key |
| `GET /api/templates` | tech | Templates. `archived=1` includes archived ones |
| `GET /api/templates/:id` | tech | One template (slug or id) with its active version and version list |
| `GET /api/templates/:id/versions/:version` | tech | One published version |
| `POST /api/templates` | manager | Create a template: `name`, `blocks` |
| `PUT /api/templates/:id` | manager | Rename, archive or bring back a template |
| `POST /api/templates/:id/versions` | manager | Publish the next version: `blocks`, `language`, `editor_note` |
| `POST /api/templates/check` | manager | Run the save rules on `blocks` without saving |
| `GET /api/templates/:id/draft` | manager | The staff only draft of a template |
| `PUT /api/templates/:id/draft` | manager | Save the draft |
| `DELETE /api/templates/:id/draft` | manager | Throw the draft away |
| `PUT /api/templates/:id/validity` | manager | Set how long a signature on this template counts: `valid_days` (1 to 3650 or null), `valid_from` (cut off date YYYY-MM-DD or null), `resign_on_new_version` (true or false). See docs/VALIDITY.md |
| `GET /api/waivers/check` | tech | Returning customer lookup by `email` and or `phone`, optional `template`: the newest signed document per template and whether it still counts (`valid`, `resign` with a reason, `no_rule`, or `none` for the asked template) |
| `GET /api/waivers/expiring` | tech | Signed documents that run out soon under their template's time limit, soonest first: `days` ahead (1 to 365, default 30), `ran_out_days` to also list those that ran out in that many past days (0 to 365, default 0), optional `template`, `limit` (1 to 500, default 200). Each item has the signing and record id, template, customer name, phone and email, ticket, `state` (`running_out` or `ran_out`), `signed_at`, `valid_until`, `days_left` and a message. A customer who signed the same document again later is left out. See docs/VALIDITY.md |
| `GET /api/events` | manager | Audit events: `signing_id`, `type`, `after`, `limit` |
| `GET /api/events/verify` | manager | Walk the whole audit chain |
| `POST /api/events/trim` | admin | Blank IP addresses and browser details on events before a date: `before` |
| `GET /api/signings` | tech | Search signings: `q`, `status` (waiting, signed, expired, void), `template`, `from`, `to`, `before`, `limit` |
| `POST /api/signings` | tech | Start a signing: `template`, `customer` {name, phone, email}, `device` {make, model, serial}, `ticket_number`, `fields`, `channel` (link, qr, kiosk), `kiosk`, `draft`, `condition` (see docs/CONDITION.md), `other_signers` (up to 3 of {role, name}, role one of guardian, owner, account_holder, other; see docs/SIGNING.md). Returns the link once. A signing in any answer lists `other_signers` with n, role, role_label and name |
| `GET /api/signings/:id` | tech | One signing with its proof, notes, audit events and connector deliveries |
| `POST /api/signings/:id/send` | tech | Send a draft and get its link |
| `POST /api/signings/:id/email` | tech | Email a fresh signing link to the customer email on the signing. Any older link stops working. Needs email set up |
| `POST /api/signings/:id/sms` | tech | Text a fresh signing link to the customer phone on the signing. Any older link stops working. Needs text messages set up. Answers `sms` {sent, to, error} and the link, so staff can copy it if the text fails. Limited by `sms_user` |
| `POST /api/signings/:id/kiosk` | tech | Send a waiting signing to a kiosk tablet: `kiosk` |
| `POST /api/signings/:id/void` | manager | Void with a `reason`. A signed record stays as it was |
| `POST /api/signings/:id/notes` | tech | Add a staff note: `text` |
| `PUT /api/signings/:id/condition` | tech | Set the device condition: `condition` with `power_on`, `damage`, `untested` and `notes`, or `condition: null` to clear it. Refused with 409 once the customer agreed to sign on screen (see docs/CONDITION.md) |
| `POST /api/signings/:id/photos` | tech | Add a device photo: a JPEG file as the request body, at most 600 KB, at most 8 per signing. Refused with 409 once locked |
| `GET /api/signings/:id/photos/:photo` | tech | One device photo, as a JPEG file |
| `DELETE /api/signings/:id/photos/:photo` | tech | Remove a device photo, until the condition is locked |
| `GET /api/records/:id` | tech | A sealed record |
| `GET /api/records/:id/pdf` | tech | The signed copy as a PDF |
| `GET /api/records/:id/audit.pdf` | tech | The audit report as a PDF |
| `GET /api/offline-held` | manager | Kiosk syncs kept for review (see `docs/OFFLINE.md`) |
| `GET /api/kiosks` | tech | Kiosk tablets |
| `POST /api/kiosks` | manager | Add a kiosk tablet: `name`, `this_device`. The kiosk key is returned once |
| `DELETE /api/kiosks/:id` | manager | Revoke a kiosk tablet |
| `GET /api/kiosk/me` | kiosk | The kiosk's own details and wording |
| `GET /api/kiosk/next` | kiosk | The next signing for this tablet, with a fresh link token |
| `POST /api/kiosk/leave` | kiosk | Leave kiosk mode with a staff `email` and `password`, plus `code` when that staff member uses two-step sign in |
| `GET /api/settings` | admin | Settings. Secrets show only as set or not set |
| `PUT /api/settings` | admin | Change settings: `shop_name`, `link_hours`, `allow_typed_signature`, `client_details_days`, `require_two_factor` (you need two-step sign in on yourself first), `sso` {enabled, issuer, client_id, client_secret, label, trust_unverified_email, require_sso} (see docs/SSO.md), `email` {from, reply_to, send_copy, api_key}, `sms` {provider (twilio, webhook or ""), twilio_account_sid, twilio_auth_token, from, webhook_url, webhook_token, country_code} (see docs/CONNECTORS.md), `openrepairpos` {url, api_key}, `limits`. A secret sent as "" is removed |
| `POST /api/settings/sms/test` | admin | Send a test text to `to`, so the shop can check its SMS provider. Limited by `sms_user` |
| `GET /api/webhooks` | admin | Webhooks and the list of events |
| `POST /api/webhooks` | admin | Add a webhook: `url`, `events`. The signing secret is returned once |
| `PUT /api/webhooks/:id` | admin | Change `url`, `events`, or pause and resume with `active` |
| `DELETE /api/webhooks/:id` | admin | Remove a webhook; its waiting deliveries stop |
| `POST /api/webhooks/:id/test` | admin | Queue a test delivery (event `ping`) |
| `GET /api/deliveries` | manager | The delivery log for webhooks, email copies and OpenRepairPOS notes: `signing_id`, `state`, `kind`, `limit` |
| `POST /api/deliveries/:id/retry` | manager | Start a fresh run of tries for a failed delivery |
| `GET /api/export/signings.csv` | manager | The signings archive as CSV |
| `GET /api/export/full.json` | admin | Everything except secrets, as JSON (see `docs/EXPORT.md`) |
| `GET /api/export/template.csv` | manager | One document as CSV with a column per field and per point: `template` (slug or id) |
| `GET /api/export/copies.zip` | manager | Signed copy PDFs as one ZIP with an index: `from`, `to` (signed date, YYYY-MM-DD), `template`, `audit=1` adds the audit reports; at most 200 records |
| `GET /api/sign/:token` | public | The customer sign page data |
| `POST /api/sign/:token/events` | public | Consent and clause marks |
| `POST /api/sign/:token/complete` | public | Sign and seal. With other signers: `other_signers_hash` from the page data and `other_signers`, one {typed_name, confirmed, signature} per person in order |
| `POST /api/sign/:token/sync` | public | A kiosk signing finished offline, sent in one go (see `docs/OFFLINE.md`) |
| `GET /api/sign/:token/photos/:photo` | public | A device photo of this signing, once the customer agreed to sign on screen |
| `GET /api/sign/:token/pdf` | public | The customer's signed copy, until the link expires (not on a kiosk) |
| `GET /api/verify/:code` | public | The public verify answer for a code |
| `POST /api/verify/:code/check` | public | Check a PDF copy against the record (raw file as the body, 5 MB at most) |

## Example

```bash
curl -s https://your-address/api/signings \
  -H "Authorization: Bearer orw_..." -H "Content-Type: application/json" \
  -d '{"template":"repair-terms","customer":{"name":"Sam Carter","email":"sam@example.com"},"device":{"make":"Apple","model":"iPhone 13"},"ticket_number":"1042"}'
```

The answer holds `signing` and `link` (`url`, `expires_at`, and the QR code as SVG in `qr_svg`). The link is shown only once.

## Parts links route

`GET /api/supplier` returns the Parts4Cells link details for the staff app. Every other method on it answers 405.
