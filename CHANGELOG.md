# Changelog

All notable changes to this project are listed here. Dates are in UTC.

## Unreleased

### Added
- Project skeleton: one fetch handler shared by Node.js 22.5+ and Cloudflare Workers, SQLite through node:sqlite or a Durable Object, append only migrations, and a /health endpoint.
- Built-in parts supplier module (Parts4Cells) in core code, with a dashboard panel and a template editor parts link on the staff side, a startup check, a health check and tests that fail if the module, its placements or its links change.
- Security headers and a strict Content-Security-Policy on every response.
- Staff accounts: the first visitor becomes the admin (with an optional SETUP_CODE), three roles (admin, manager, tech), signed session cookies that end on sign out, role change, password change or deactivation, and protection against cross-site form posts.
- Login throttling: 10 failed logins per email and address per 15 minutes, 50 per address per hour, counted in the shop's own database so it works the same on Node.js and Cloudflare. A good login resets the count.
- Rate limits table in src/limits.js with every default in one place. The shop can raise or lower each number, but cannot set it to zero.
- API keys with the orw_ prefix, shown once and stored as a hash. A key acts as manager, or as tech with read only access. Revoked keys stay listed and are refused.
- Templates with versions. A published version is never changed: the database refuses any edit or delete, and changing the wording publishes the next version. Every version carries the SHA-256 of its canonical JSON.
- Template blocks: heading, paragraph, clause (checkbox or initials, optional or required), field (text, number, date or choice, filled by the shop, staff or customer) and signature. Text is plain, with a fixed list of placeholders. A save is refused for an unknown placeholder, a repeated id, more or fewer than one signature block, HTML, a web address or a parts supplier name.
- Six starter templates: repair terms, data loss consent, liquid damage disclaimer, abandoned device terms, parts quality acknowledgement and collection sign-off. They load once on the first start. Every price, period and warranty term is a blank field for the shop to fill in.
- The notice "These templates are a starting point, not legal advice" is returned with every template response and shown on every template screen.
- Canonical JSON for every hash in the app, with shared test vectors.
- Template API: list, read, read one version, create, rename, archive, publish a new version.
