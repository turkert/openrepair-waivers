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
