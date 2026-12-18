# channels/whatsapp

Nudges in WhatsApp through Meta's **WhatsApp Cloud API** (Graph API, plain `fetch`, no SDK, no Twilio).

- **Link**: Settings → Where nudges reach you → WhatsApp → **Link**. The app shows a code and a `wa.me` link. The person
  sends `link CODE` to our number. Their own message proves the number and opens the 24-hour window.
- **Send**: inside 24 hours of their last message → text with reply buttons (a list for 4+ actions). Outside → the
  template below. A reply to the template opens the window, and the nudge comes back with its buttons.
- **Answer**: a button tap answers the nudge (`yes`, `no`, `bad`, …) like Telegram. A plain `yes`/`no`, or the label
  of an action, answers the newest open nudge. `stop` unlinks.
- **Webhook**: `GET/POST ${NODE_URL}/webhooks/whatsapp`. GET is Meta's verify handshake (`WHATSAPP_VERIFY_TOKEN`); POST
  must carry `X-Hub-Signature-256` = HMAC-SHA256 of the raw body with `WHATSAPP_APP_SECRET`.

## The message template (submit this one)

| Field | Value |
|---|---|
| Name | `opportune_nudge` |
| Category | **Utility** |
| Language | English (`en`) — if you pick "English (US)", set `WHATSAPP_TEMPLATE_LANG=en_US` |
| Header | none |
| Body | see below |
| Footer | `Reply "stop" to turn these off.` |
| Buttons | none |

Body (two variables; WhatsApp does not let a body start or end with a variable):

```
Nudge from opportune: {{1}}

Open {{2}} to answer, or reply here.
```

Sample values for the review:
- `{{1}}`: `Eileen has her porchlight on, 4 minutes from you. Drop by?`
- `{{2}}`: `https://<your node>/app#nudges`

The node fills `{{1}}` with the nudge text on one line (WhatsApp refuses newlines, tabs and runs of spaces in a
variable; at most 700 characters) and `{{2}}` with `${NODE_URL}/app#nudges`.

## Meta setup

1. developers.facebook.com → **Create app** → type **Business** → add the **WhatsApp** product.
2. WhatsApp → **API Setup**: copy the **Phone number ID** → `WHATSAPP_PHONE_NUMBER_ID`. The free test number works
   for up to 5 listed recipients; add a real number for everyone else.
3. Business Settings → **System users** → add one (Admin) → assign the app and the WhatsApp account → **Generate token**
   with `whatsapp_business_messaging` and `whatsapp_business_management`, no expiry → `WHATSAPP_TOKEN`.
4. App settings → **Basic** → **App secret** → `WHATSAPP_APP_SECRET`.
5. WhatsApp → **Configuration** → Webhook: Callback URL `${NODE_URL}/webhooks/whatsapp`, Verify token =
   `WHATSAPP_VERIFY_TOKEN` (already in `.env`). Then **Manage** → subscribe to **messages**.
6. WhatsApp → **Message templates** → create the template above; wait for approval.
7. Restart the node. Settings shows WhatsApp as ready; if not, it names the missing env vars.

For real use Meta wants business verification and an approved display name. Utility template messages cost a few
cents each outside the 24-hour window; replies inside the window are free.

## Env

`WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TEMPLATE`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`
(all needed), and optional `WHATSAPP_TEMPLATE_LANG` (default `en`), `WHATSAPP_NUMBER` (digits for `wa.me` links;
default: read from Graph at boot), `WHATSAPP_GRAPH_URL` (default `https://graph.facebook.com/v23.0`).

Tests: `tests/channels.test.js` runs all of this against a fake Graph API.
