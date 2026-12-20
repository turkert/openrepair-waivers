// MVP item 15: the API reference and the code cannot drift apart, and the public text rules hold
// in every public file (MVP item 18).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('every API route is in docs/API.md, and every row there is a route', () => {
  const { routeTable } = require('../src/api');
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'API.md'), 'utf8');
  const rows = [...doc.matchAll(/^\| `(GET|POST|PUT|DELETE) \/api(\/[^`]+)` \| (\w+) \|/gm)].map((m) => `${m[1]} ${m[2]} ${m[3]}`).sort();
  const code = routeTable().map((r) => `${r.method} ${r.path} ${r.access}`).sort();
  assert.deepStrictEqual(rows, code);
});

test('public text: no em or en dash, no emoji, no legal validity claim, in README, docs, public/ and templates', () => {
  const files = ['README.md', 'CHANGELOG.md', 'src/starter-templates.js', 'src/sign-wording.js', 'src/sign-languages.js']
    .concat(fs.readdirSync(path.join(ROOT, 'docs')).map((f) => `docs/${f}`))
    .concat(fs.readdirSync(path.join(ROOT, 'public')).filter((f) => /\.(html|js|css)$/.test(f)).map((f) => `public/${f}`));
  for (const f of files) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(text, /[–—]/, `${f} holds an en or em dash`);
    assert.doesNotMatch(text, /\p{Extended_Pictographic}/u, `${f} holds an emoji`);
    // Code comments may say what the app never claims; shown text may not claim it.
    const shown = f.endsWith('.js') ? text.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n') : text;
    assert.doesNotMatch(shown, /\b(this|the|your|every|each|our) (templates?|signatures?|records?|documents?) (is|are) legally (valid|binding|enforceable)\b|guaranteed (valid|enforceable)/i, `${f} claims legal validity`);
  }
});
