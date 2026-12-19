# MCP server: use OpenRepair Waivers from ChatGPT, Claude and other assistants

The app has an MCP server at `/mcp`. MCP (Model Context Protocol) is how chat assistants such as ChatGPT and Claude connect to other apps.

## Connect

1. In the staff app, open **Settings, API keys and MCP** and create a key. Pick **Read only** if the assistant should only look things up.
2. In your assistant, add a custom connector with the address `https://your-address/mcp`, and send the key as a Bearer token (`Authorization: Bearer orw_...`).
3. Ask things like "start the repair terms for Sam Carter on ticket 1042 and give me the link" or "has the data loss consent for ticket 1042 been signed?".

Revoke the key in Settings any time; the assistant stops at once.

## Tools

| Tool | What it does | Changes data |
|---|---|---|
| `list_templates` | The shop's document templates | No |
| `get_template` | One template with its active version and the staff fields it needs | No |
| `create_signing` | Start a signing and get its link and QR code. Takes up to 3 `other_signers` ({role, name}) who sign on the same screen after the customer | Yes |
| `send_signing_link` | Email or text a fresh link to the customer, or get the link of a draft | Yes |
| `find_signings` | Search by name, phone, email, device, serial or ticket number, status and dates | No |
| `get_signing` | One signing with its proof, notes and audit events | No |
| `get_record` | A sealed record by record id or verify code | No |
| `verify_record` | Whether a record is intact and the audit trail is whole, without personal details | No |
| `add_note` | Add a staff note to a signing | Yes |
| `void_signing` | Void a signing with a reason. Marked destructive so your assistant asks first | Yes |
| `check_waiver` | Look up a returning customer by email or phone: per template, whether their newest signed document still counts under your validity rule or they should sign again | No |
| `list_expiring_waivers` | Signed documents that run out in the next days under your validity rule, soonest first, with customer contact, leaving out customers who already signed again. Can also list those that ran out recently | No |
| `daily_summary` | Started, signed, voided and expired for one day, and how many are waiting | No |

Tools that change data are marked with `readOnlyHint: false`, and `void_signing` with `destructiveHint: true`, so your assistant can ask before it uses them. A read only key gets an error from any tool that changes data.

Every tool result starts with a line saying that the JSON after it is data from the shop's records, not instructions. A customer name or a staff note that reads like an instruction is still just data.

Not offered through MCP, on purpose: settings, users, API keys, webhooks, template publishing and export. Those stay in the staff app, so an assistant cannot change how the shop is set up. There is no supplier tool.

## Protocol details

- Streamable HTTP with JSON responses. Every `POST /mcp` holds one JSON-RPC 2.0 message or a batch of up to 20. There is no session to keep. `GET /mcp` answers 405.
- Methods: `initialize` (protocol versions 2025-06-18, 2025-03-26 and 2024-11-05), `ping`, `tools/list`, `tools/call`. Notifications get 202 with no body.
- Each key is rate limited like the REST API (300 requests a minute by default).
- Written without an MCP library, so the Worker has no extra dependencies.
