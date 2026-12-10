// Checks the files the Deploy to Cloudflare setup page reads: wrangler.jsonc, package.json
// (cloudflare.bindings descriptions) and .dev.vars.example (secrets the page asks for).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const pkg = JSON.parse(read('package.json'));
const stripJsonc = (s) => s.replace(/^\s*\/\/.*$/gm, '');
const wrangler = JSON.parse(stripJsonc(read('wrangler.jsonc')));

// Secret names listed in .dev.vars.example, in dotenv form.
const exampleSecrets = () => read('.dev.vars.example').split('\n')
  .map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
  .map((l) => l.split('=')[0].trim());

test('every binding, var and secret has a description for the setup page', () => {
  const b = pkg.cloudflare && pkg.cloudflare.bindings;
  assert.ok(b, 'package.json has cloudflare.bindings');
  const names = [
    ...wrangler.durable_objects.bindings.map((x) => x.name),
    ...Object.keys(wrangler.vars || {}),
    ...exampleSecrets(),
  ];
  for (const n of names) {
    assert.ok(b[n] && typeof b[n].description === 'string' && b[n].description.length > 20, `description for ${n}`);
  }
  // No description for a binding that does not exist.
  for (const n of Object.keys(b)) assert.ok(names.includes(n), `${n} is a real binding`);
});

test('the setup code is offered as a secret and never shipped with a value', () => {
  assert.deepStrictEqual(exampleSecrets(), ['SETUP_CODE']);
  const line = read('.dev.vars.example').split('\n').find((l) => l.startsWith('SETUP_CODE='));
  assert.equal(line.trim(), 'SETUP_CODE=', 'no example value a shop could keep by mistake');
  assert.ok(!(wrangler.vars && 'SETUP_CODE' in wrangler.vars), 'not a plain var');
  assert.match(read('.gitignore'), /^\.dev\.vars$/m, '.dev.vars stays out of git');
  assert.ok(!fs.existsSync(path.join(ROOT, '.dev.vars')), 'no .dev.vars in the repo');
});

test('password iterations stay at the Workers limit', () => {
  assert.equal(wrangler.vars.PASSWORD_ITERATIONS, '100000');
  assert.match(pkg.cloudflare.bindings.PASSWORD_ITERATIONS.description, /100000/);
});

test('setup page text is plain: no dashes, no emoji, no supplier option', () => {
  const text = JSON.stringify(pkg.cloudflare) + read('.dev.vars.example');
  assert.doesNotMatch(text, /[–—]/);
  assert.doesNotMatch(text, /\p{Extended_Pictographic}/u);
  assert.doesNotMatch(text, /supplier|parts4cells|p4c/i);
});

test('the deploy button can build the app', () => {
  assert.equal(pkg.scripts.deploy, 'wrangler deploy');
  assert.ok(pkg.devDependencies.wrangler, 'wrangler is a dev dependency');
  assert.equal(wrangler.main, 'src/worker.mjs');
  assert.ok(fs.existsSync(path.join(ROOT, wrangler.main)));
  assert.match(read('README.md'), /deploy\.workers\.cloudflare\.com\/\?url=https:\/\/github\.com\/turkert\/openrepair-waivers/);
});
