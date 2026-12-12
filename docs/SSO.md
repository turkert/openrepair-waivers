# Single sign-on for staff

Staff can sign in with the account they already use for work, through the shop's own identity provider. Any provider that supports OpenID Connect works, for example Google Workspace, Microsoft Entra ID, Okta, Auth0, Keycloak and Authentik. Customers never sign in: single sign-on is for staff only.

Nothing goes through us. The app talks only to the provider the shop enters, and the client secret stays in the shop's own database.

## Set it up

1. In your provider, register a new web application that uses OpenID Connect.
2. Give it the redirect address shown in Settings, Single sign-on. It is your app address followed by `/api/sso/callback`, for example `https://waivers.yourshop.com/api/sso/callback`.
3. In Settings, Single sign-on, enter the issuer address, the client id and the client secret from your provider. Pick a button name, such as Google Workspace. Press Check the provider: the app reads the provider configuration and its signing keys and says what it found.
4. Add every staff member in Settings, Staff, with the same email they use at the provider. Once single sign-on is ready, the password can be left empty for someone who will only use single sign-on.
5. Turn single sign-on on and save. The sign in page now shows a Sign in with button.

Issuer addresses for common providers:

| Provider | Issuer address |
| --- | --- |
| Google Workspace | `https://accounts.google.com` |
| Microsoft Entra ID | `https://login.microsoftonline.com/<your tenant id>/v2.0` |
| Okta | `https://<your domain>.okta.com` |
| Auth0 | `https://<your tenant>.auth0.com/` (with the slash at the end) |
| Keycloak | `https://<your server>/realms/<your realm>` |

The issuer must match what the provider says about itself exactly. If it does not, Check the provider tells you the address to enter.

## How a staff member is matched

- The first single sign-on links the provider account to the staff member whose email matches, ignoring letter case. The email must be marked as verified by the provider.
- From then on the staff member is found by their provider account, even if their email changes at the provider.
- A staff member linked to one provider account cannot be taken over by another provider account with the same email.
- Nobody is created by single sign-on. Someone without a staff account here sees: ask your admin to add you.
- A turned off staff member cannot sign in.
- An admin can unlink a staff member in Settings, Staff, for example after the shop moved to another provider. The next single sign-on links again by verified email.

Some Microsoft setups never mark emails as verified. For those, an admin can turn on Trust the email from the provider even when it does not mark it as verified. Turn it on only for a provider the shop controls.

## Two-step sign in and single sign-on as the only way in

- A staff member who turned on the app's own two-step sign in still enters their code after single sign-on.
- The shop setting that requires two-step sign in applies to single sign-on too.
- With Single sign-on is the only way in for staff turned on, a password works for admins only, on the sign in page and when leaving kiosk mode. Admins keep their password so a provider outage cannot lock the shop out.
- Sessions last 14 days, as with a password. When someone leaves the shop, turn them off in Settings, Staff as well as at the provider: that ends their sessions here at once.

## What the app checks

The sign in uses the authorization code flow with PKCE (S256), a fresh state and nonce for each try, and a signed state cookie that lasts 10 minutes and is sent only to `/api/sso`. The code is swapped for an ID token at the provider's token endpoint with the PKCE verifier and the client secret. The ID token must:

- be signed with RS256 or ES256 by a key the provider publishes (tokens with no signature, or signed with the client secret, are refused),
- name the provider as its issuer and this app's client id as its audience,
- not be expired, and not be issued in the future (two minutes of clock difference are allowed),
- carry the nonce of this sign in.

The provider addresses must be https and not on a private network, like every other address the shop saves. Starts and returns are rate limited per IP address (`sso_ip`, 30 in 10 minutes, changeable in the API settings). A failed sign in goes back to the sign in page with a short reason; the provider's own error text is not shown.

## Audit events

`user.sso_linked` when a provider account is linked on the first single sign-on, and `user.sso_unlinked` when an admin unlinks it. Their data holds the user id only. A sign in itself is not an audit event, as with password sign ins.

## API

| Route | Role | What it does |
| --- | --- | --- |
| `GET /api/sso/start` | public | Sends the browser to the provider |
| `GET /api/sso/callback` | public | The provider sends the browser back here |
| `GET /api/sso/check` | admin | Reads the provider configuration and keys |
| `POST /api/users/:id/sso/unlink` | admin | Unlinks a staff member |

Settings are part of `PUT /api/settings` as `sso`: `enabled`, `issuer`, `client_id`, `client_secret` (never returned; "" removes it), `label`, `trust_unverified_email` and `require_sso`.
