# Changelog

All notable changes to this project are listed here. Dates are in UTC.

## Unreleased

### Added
- Project skeleton: one fetch handler shared by Node.js 22.5+ and Cloudflare Workers, SQLite through node:sqlite or a Durable Object, append only migrations, and a /health endpoint.
- Built-in parts supplier module (Parts4Cells) in core code, with a dashboard panel and a template editor parts link on the staff side, a startup check, a health check and tests that fail if the module, its placements or its links change.
- Security headers and a strict Content-Security-Policy on every response.
