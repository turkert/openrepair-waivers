#!/usr/bin/env node
// Check a full JSON export without the app: every sealed record is re-hashed and the whole audit
// chain is walked. Usage: npm run check-export -- openrepair-waivers-export-YYYY-MM-DD.json
const fs = require('node:fs');
const { checkExport } = require('../src/exports');

const file = process.argv[2];
if (!file) { console.error('Usage: npm run check-export -- <export file.json>'); process.exit(2); }
let data;
try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.error(`Cannot read ${file}: ${e.message}`); process.exit(2); }
const r = checkExport(data);
if (r.ok) {
  console.log(`Export checks out: ${r.records} sealed records match their hashes, and ${r.events} audit events chain to ${r.head}.`);
  process.exit(0);
}
console.log('Problems found:');
for (const p of r.problems) console.log(`- ${p}`);
process.exit(1);
