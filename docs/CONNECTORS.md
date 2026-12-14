# Connectors: email, text messages, webhooks and OpenRepairPOS

With nothing set up, the app sends nothing anywhere. Each connector is set up by the shop, in its own accounts, in **Settings**.

## How deliveries are sent

Every outgoing delivery (a webhook, a signed copy by email, a note on an OpenRepairPOS ticket) is written to the `outbox` table in the same transaction as the step it follows, so a crash cannot lose it. It is sent after the response, never before: a slow receiving side never slows down a signing.

- **On Cloudflare** the Durable Object keeps one alarm set to the earliest delivery that is due. The alarm sends up to 20, catches every error itself and sets the next alarm.
- **On Node.js** the app checks every 30 seconds and right after each response.

Every try is in the delivery log (Settings, Deliveries) with its time, its answer code and the first 200 characters of the error. The response body is never stored. Log rows are kept 30 days. They are not audit events, so pruning them never touches the chain.

A failed delivery can be started again with **Retry now**.

## Webhooks

Add an `https` address and pick the events. Private network addresses (such as `localhost`, `10.x`, `192.168.x`) are refused, and redirects are not followed, so a saved address cannot be used to reach the shop's own network.

| Event | When |
|---|---|
| `signing.created` | Staff started a signing |
| `signing.sent` | A link was made (copied, QR code, kiosk or email) |
| `signing.opened` | The customer opened the link for the first time |
| `signing.completed` | The record was sealed |
| `signing.voided` | Staff voided the signing |
| `signing.expired` | The link ran out before it was signed |
| `template.published` | A new template version was published |

Each delivery is a `POST` with this JSON body:

```json
{
  "id": "dlv_3f2a...",
  "type": "signing.completed",
  "created_at": "2026-12-09T10:00:20.000Z",
  "data": {
    "signing": { "id": 42, "status": "completed", "channel": "kiosk", "ticket_number": "1042",
      "template": { "slug": "repair-terms", "version": 3, "version_hash": "..." },
      "created_at": "...", "completed_at": "..." },
    "record": { "id": "rec_...", "verify_code": "ABCD-EFGH-JKLM", "record_hash": "..." }
  }
}
```

A payload holds ids, status, the template and the ticket number. It holds no customer name, phone, email or signature. An endpoint that needs them reads the record with an API key.

Headers on every try:

- `X-OpenRepair-Waivers-Id`: the same on every try of one event, so you can drop duplicates.
- `X-OpenRepair-Waivers-Timestamp`: Unix seconds of this try.
- `X-OpenRepair-Waivers-Event`: the event type.
- `X-OpenRepair-Waivers-Signature`: `sha256=` and the HMAC SHA-256 hex of `id.timestamp.body` with the webhook's secret. The secret (`whsec_...`) is shown once, when the webhook is added.

Check a delivery in Node.js:

```js
const crypto = require('node:crypto');
const want = 'sha256=' + crypto.createHmac('sha256', secret).update(`${id}.${timestamp}.${rawBody}`).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(want), Buffer.from(signatureHeader));
```

Tries: any 2xx answer is success. Otherwise the delivery is tried again after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours, 12 hours and 24 hours, 8 tries over about 45 hours, each wait with up to 10 percent extra. Each try has a 10 second timeout. A `410 Gone` answer stops the tries and pauses the webhook. When 3 events in a row fail every try, the webhook pauses too. Resume it in Settings, Webhooks.

## Email

Email goes out through the shop's own [Resend](https://resend.com) account, from an address on a domain the shop verified there. In Settings, Email, enter the sender (`Your Shop <repairs@yourshop.com>`), an optional reply to address and the Resend API key. The key can also come from the `RESEND_API_KEY` variable in the deployment, the same name OpenRepairPOS uses, which wins over a saved key. The key is stored in the shop's own database and no route ever returns it.

What is sent:

- **The signing link**, when staff press Send by email. The link is made and sent right away and is never stored, only its hash, as for every link. Sending again makes a fresh link and the older one stops working. If the email fails, staff still see the link to copy.
- **The signed copy**, as a PDF attachment, to the customer email on the signing, after they sign. This can be turned off in Settings, Email. It is tried up to 4 times. A sent copy writes a `copy.sent` audit event.

Emails never name a parts supplier. SMTP for self hosting is something we're working on.

## Text messages

Text messages go out through the shop's own SMS provider, and the provider bills the shop for them. Set it up in Settings, Text messages. There are two ways:

- **Twilio.** Enter the Account SID (`AC...`), the auth token and who the texts come from: a phone number in your Twilio account with its country code, a Messaging Service SID (`MG...`), or a sender name of up to 11 letters and digits where your country allows one. The same deployment variables as OpenRepairPOS also work and win over saved values: `TWILIO_SID`, `TWILIO_TOKEN` and `TWILIO_FROM`. With all three set, nothing needs choosing in Settings.
- **Your own SMS gateway.** Any https address that takes a `POST` with this JSON body and answers 2xx once the text is on its way: `{ "type": "sms", "to": "+447700900123", "body": "..." }`. An optional token is sent as `Authorization: Bearer`. This fits n8n, Make, Zapier, a phone running an SMS gateway app, or another provider's API behind a small relay. The address follows the same rules as webhooks: https, no private network address, no redirects followed.

The auth token and the gateway token are kept in the shop's own database. No route returns them and the full export leaves them out.

What is sent: **the signing link**, when staff press Send by text message, from the screen after starting a signing or from a waiting signing's page. As with email, a fresh link is made and sent right away, never stored (only its hash), and any older link stops working. If the text fails, staff still see the link to copy. The text says the shop name, the document name (cut at 60 characters), the ticket number when there is one, the link and when it expires, and is at most 480 characters. The MCP tool `send_signing_link` takes `by: "sms"` too.

Phone numbers: SMS providers need the number with its country code, such as `+447700900123`. A customer phone typed with a plus sign or `00` is used as it is. A phone typed without one takes the **default country code** from Settings, Text messages, with one leading 0 dropped (so `07700 900123` with `+44` becomes `+447700900123`). With no default set, staff see a plain message asking for the country code, and no link is made.

Cost guard: each staff member or API key can send 30 texts an hour (`sms_user`, changeable in the API settings). Settings, Text messages has a Send test box for checking the setup.

Text messages never name a parts supplier. A text with the signed copy link after signing is something we're working on.

## OpenRepairPOS

In Settings, OpenRepairPOS, enter the OpenRepairPOS address and an API key made there. When a signing with a ticket number is signed, the app looks the ticket up by its number (`GET /api/tickets?q=`) and adds an internal note to it (`POST /api/tickets/:id/notes`) with the verify code, the verify link and the record hash. The ticket number must match exactly. A sent note writes a `pos.attached` audit event. If the ticket is not found or OpenRepairPOS cannot be reached, the note is tried up to 4 times and shown as failed in Deliveries; the signing itself is complete either way.

## No supplier connector

No connector type, webhook payload, setting, API route or MCP tool can add, change or hide a parts supplier.
