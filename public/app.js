// OpenRepair Waivers staff app (MVP items 7, 8 and 9): setup, sign in, dashboard, new signing (on a
// kiosk tablet, by QR code or by link), the signings archive with search and filters, the record
// view with notes and void, the templates list, the template editor and the kiosk screen.
// Plain JavaScript with no build step. Every value from the server is shown with textContent, never
// as HTML, and the page runs no inline script (see the Content-Security-Policy in src/app.js).
(function () {
  'use strict';

  const view = document.getElementById('view');
  const menu = document.getElementById('menu');
  const panel = document.getElementById('supplier-panel');
  const state = { me: null, status: null, templates: null };

  // ---------- small helpers

  // h('p', { class: 'muted' }, 'text', child) builds an element. Strings become text nodes.
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'on') { for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn); continue; }
      if (k === 'text') { el.textContent = v; continue; }
      el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  // <conditions> Conditional blocks (phase 4). Kept in step with met() in src/conditions.js;
  // test/conditions.test.js runs this copy, the sign page copy and the server copy on the same cases.
  function showIfMet(cond, value) {
    const filled = !(value === null || value === undefined || value === '');
    if (cond.op === 'filled') return filled;
    if (cond.op === 'empty') return !filled;
    const hit = filled && cond.values.some((x) => String(x) === String(value));
    if (cond.op === 'is') return hit;
    if (cond.op === 'is_not') return filled && !hit;
    return false;
  }
  // </conditions>

  const SHOW_OPS = [['is', 'is one of'], ['is_not', 'is not one of'], ['filled', 'has an answer'], ['empty', 'has no answer']];
  // "Shown only when Liquid found is Yes", for the editor and the preview.
  function conditionText(cond, blocks) {
    const f = blocks.find((x) => x.type === 'field' && x.id === cond.field);
    const name = f ? (f.label || f.id) : cond.field;
    if (cond.op === 'filled') return `Shown only when ${name} has an answer`;
    if (cond.op === 'empty') return `Shown only when ${name} has no answer`;
    return `Shown only when ${name} ${cond.op === 'is_not' ? 'is not' : 'is'} ${(cond.values || []).join(' or ')}`;
  }

  class ApiError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  }

  async function api(method, path, body) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    let r;
    try { r = await fetch('/api' + path, opts); } catch { throw new ApiError('Cannot reach the app. Check the internet connection and try again.', 0); }
    let data = null;
    try { data = await r.json(); } catch { data = null; }
    if (r.status === 401 && !['/login', '/login/two-factor', '/me', '/me/two-factor/disable'].includes(path)) { state.me = null; showLogin(); throw new ApiError('Please sign in again.', 401); }
    if (r.status === 403 && data && data.two_factor_setup_required && state.me) { state.me.two_factor_setup_required = true; showAccount(); }
    if (!r.ok) throw new ApiError((data && data.error) || `The app answered with status ${r.status}`, r.status);
    return data;
  }

  const RANK = { tech: 1, manager: 2, admin: 3 };
  const can = (role) => state.me && RANK[state.me.role] >= RANK[role];

  function when(isoText) {
    if (!isoText) return '';
    const d = new Date(isoText);
    return Number.isNaN(d.getTime()) ? isoText : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
  const dayText = (isoText) => (isoText ? new Date(isoText).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '');

  function errorBox() { return h('p', { class: 'error', role: 'alert' }); }
  function showError(box, e) { box.textContent = e && e.message ? e.message : String(e); }

  function screen(title, ...kids) {
    view.replaceChildren(h('section', { class: 'card' }, h('h1', { text: title }), ...kids));
    view.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }

  function field(label, input, hint) {
    const id = input.id || `f-${Math.random().toString(36).slice(2, 9)}`;
    input.id = id;
    return h('div', { class: 'field' }, h('label', { for: id, text: label }), input, hint ? h('p', { class: 'muted small', text: hint }) : null);
  }

  // Status as shown to staff. Waiting covers draft, sent and opened.
  const STATUS = { draft: 'Waiting', sent: 'Waiting', opened: 'Waiting', completed: 'Signed', expired: 'Expired', voided: 'Void' };
  const badge = (s) => h('span', { class: `badge s-${s}`, text: STATUS[s] || s });

  function deviceText(d) { return [d.make, d.model].filter(Boolean).join(' ') + (d.serial ? ` (${d.serial})` : ''); }

  // ---- device condition record (phase 4). The labels match CONDITION in src/sign-wording.js, which
  // is what the customer sees; test/condition.test.js checks they stay equal.
  const CONDITION_LABELS = {
    power: { yes: 'Yes', no: 'No', not_tested: 'Not checked' },
    areas: {
      screen: 'Screen', back: 'Back glass or cover', frame: 'Frame or edges', camera_lens: 'Camera lens',
      buttons: 'Buttons', charging_port: 'Charging port', speaker_mic: 'Speaker or microphone openings',
      liquid_indicator: 'Signs of liquid contact', other: 'Other',
    },
    functions: {
      touch: 'Touch screen', display: 'Display', biometrics: 'Face or fingerprint unlock', cameras: 'Cameras',
      speakers: 'Speakers', microphone: 'Microphone', charging: 'Charging', wireless: 'Wi-Fi and Bluetooth',
      cellular: 'Calls and mobile data', buttons: 'Buttons', sensors: 'Sensors',
    },
  };
  const PHOTO = { side: 1600, bytes: 600 * 1024, max: 8 };

  // ---- other people signing (phase 4). The role labels match COSIGN.roles in src/sign-wording.js,
  // which is what the customer sees; test/signers.test.js checks they stay equal.
  const SIGNER_ROLES = { guardian: 'Parent or guardian', owner: 'Device owner', account_holder: 'Account holder', other: 'Other signer' };
  const SIGNER_MAX = 3;

  // ---- sign page languages (phase 4). Equal to LANGUAGES in src/sign-wording.js, which
  // test/languages.test.js checks. A template in another language gets the English sign page.
  const SIGN_LANGUAGES = [['en', 'English'], ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'], ['pt', 'Português']];
  const signLanguageOf = (code) => { const c = String(code || 'en').toLowerCase(); return SIGN_LANGUAGES.find(([k]) => k === c || k === c.split('-')[0]); };

  // Rows of role and name. initial: [{ role, name }]. value() gives what the API takes.
  function signersEditor(initial) {
    const rows = [];
    const list = h('div', { class: 'stack' });
    const add = h('button', { type: 'button', class: 'secondary', text: 'Add a person', on: { click: () => { addRow(); rows[rows.length - 1].name.focus(); } } });
    function renumber() {
      rows.forEach((r, i) => { r.legend.textContent = `Signer ${i + 2}`; });
      add.hidden = rows.length >= SIGNER_MAX;
    }
    function addRow(v = {}) {
      if (rows.length >= SIGNER_MAX) return;
      const role = h('select', { 'aria-label': 'Role' }, Object.entries(SIGNER_ROLES).map(([k, l]) => h('option', { value: k, text: l, selected: v.role === k })));
      const name = h('input', { maxlength: 100, autocomplete: 'off', value: v.name || '' });
      const legend = h('legend');
      const row = { role, name, legend };
      row.node = h('fieldset', { class: 'signer-row' }, legend, field('Role', role), field('Full name', name),
        h('button', { type: 'button', class: 'secondary', text: 'Remove', on: { click: () => { rows.splice(rows.indexOf(row), 1); row.node.remove(); renumber(); } } }));
      rows.push(row);
      list.append(row.node);
      renumber();
    }
    (initial || []).forEach(addRow);
    renumber();
    return {
      node: h('div', { class: 'stack' }, h('p', { class: 'hint', text: 'For example a parent or guardian, or the owner of the device. They sign on the same screen after the customer, so they need to be there.' }), list, add),
      value() { return rows.length ? rows.map((r) => ({ role: r.role.value, name: r.name.value })) : undefined; },
      count() { return rows.length; },
    };
  }

  // The form staff fill in. initial: a stored condition or null. value() gives what the API takes.
  function conditionEditor(initial) {
    const c = initial || {};
    const power = h('select', null, Object.entries(CONDITION_LABELS.power).map(([k, v]) => h('option', { value: k, text: v, selected: (c.power_on || 'not_tested') === k })));
    const damage = Object.fromEntries((c.damage || []).map((d) => [d.area, d.note || '']));
    const areaRows = Object.entries(CONDITION_LABELS.areas).map(([k, label]) => {
      const box = h('input', { type: 'checkbox', checked: k in damage });
      const note = h('input', { maxlength: 200, 'aria-label': `Note for ${label}`, placeholder: k === 'other' ? 'Say what and where' : 'Short note, optional', value: damage[k] || '' });
      note.hidden = !box.checked;
      box.addEventListener('change', () => { note.hidden = !box.checked; if (box.checked) note.focus(); });
      return { k, box, note, node: h('div', { class: 'condition-row' }, h('label', { class: 'choice' }, box, ` ${label}`), note) };
    });
    const untested = new Set(c.untested || []);
    const fnBoxes = Object.entries(CONDITION_LABELS.functions).map(([k, label]) => ({ k, box: h('input', { type: 'checkbox', checked: untested.has(k) }), label }));
    const notes = h('textarea', { rows: 3, maxlength: 1000 });
    notes.value = c.notes || '';
    const node = h('div', { class: 'stack condition-editor' },
      field('Turns on', power),
      h('fieldset', null, h('legend', { text: 'Visible damage. Leave all unticked for none seen.' }), areaRows.map((r) => r.node)),
      h('fieldset', null, h('legend', { text: 'Could not be checked before the repair' }), h('div', { class: 'condition-grid' }, fnBoxes.map((f) => h('label', { class: 'choice' }, f.box, ` ${f.label}`)))),
      field('Notes about the condition', notes, 'The customer sees these notes and the photos before signing. Keep private remarks in staff notes.'));
    return {
      node,
      value: () => ({
        power_on: power.value,
        damage: areaRows.filter((r) => r.box.checked).map((r) => (r.note.value.trim() ? { area: r.k, note: r.note.value } : { area: r.k })),
        untested: fnBoxes.filter((f) => f.box.checked).map((f) => f.k),
        notes: notes.value.trim() ? notes.value : undefined,
      }),
    };
  }

  function conditionView(c, photoUrl) {
    const L = CONDITION_LABELS;
    return h('div', null,
      h('dl', { class: 'details' },
        h('dt', { text: 'Turns on' }), h('dd', { text: L.power[c.power_on] || 'Not checked' }),
        h('dt', { text: 'Visible damage' }), h('dd', { text: (c.damage || []).length ? c.damage.map((d) => (d.note ? `${L.areas[d.area]}: ${d.note}` : L.areas[d.area])).join('; ') : 'None seen' }),
        h('dt', { text: 'Not checked' }), h('dd', { text: (c.untested || []).length ? c.untested.map((f) => L.functions[f]).join(', ') : 'None listed' }),
        c.notes ? h('dt', { text: 'Notes' }) : null, c.notes ? h('dd', { class: 'pre', text: c.notes }) : null),
      photoList(c.photos || [], photoUrl, null));
  }

  function photoList(photos, photoUrl, onRemove) {
    if (!photos.length) return null;
    return h('ul', { class: 'photo-grid' }, photos.map((p, i) => h('li', null,
      h('a', { href: photoUrl(p.id), target: '_blank', rel: 'noopener' }, h('img', { src: photoUrl(p.id), alt: `Device photo ${i + 1} of ${photos.length}`, loading: 'lazy', width: p.width, height: p.height })),
      h('p', { class: 'muted small hash', text: `SHA-256 ${p.sha256.slice(0, 16)}...` }),
      onRemove ? h('button', { type: 'button', class: 'secondary', text: 'Remove', on: { click: () => onRemove(p) } }) : null)));
  }

  // A camera photo as a JPEG of at most PHOTO.side pixels and PHOTO.bytes, drawn on a canvas here
  // in the browser. Nothing is sent anywhere but this app.
  function readImage(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = () => reject(new Error('That file could not be read.'));
      fr.onload = () => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('That file is not a photo this browser can open.'));
        img.src = fr.result;
      };
      fr.readAsDataURL(file);
    });
  }
  async function toJpeg(file) {
    const img = await readImage(file);
    let side = PHOTO.side;
    for (let i = 0; i < 6; i++) {
      const s = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * s));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * s));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', i < 2 ? 0.82 : 0.7));
      if (blob && blob.size <= PHOTO.bytes) return blob;
      side = Math.round(side * 0.8);
    }
    throw new Error('That photo could not be made small enough. Try another one.');
  }
  async function uploadPhoto(signingId, blob) {
    let r;
    try { r = await fetch(`/api/signings/${signingId}/photos`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'image/jpeg' }, body: blob }); } catch { throw new ApiError('Cannot reach the app. Check the internet connection and try again.', 0); }
    let data = null;
    try { data = await r.json(); } catch { data = null; }
    if (!r.ok) throw new ApiError((data && data.error) || `The app answered with status ${r.status}`, r.status);
    return data;
  }

  // The Device condition part of a signing page: a form until the customer starts signing, then read only.
  function conditionPanel(s, routeId) {
    const c = s.condition || { photos: [], locked: true };
    const photoUrl = (pid) => `/api/signings/${s.id}/photos/${pid}`;
    if (c.locked) {
      return h('section', { class: 'condition-panel' }, h('h2', { text: 'Device condition' }),
        c.set || c.photos.length ? conditionView(c, photoUrl) : h('p', { text: 'Not written down for this signing.' }),
        c.set || c.photos.length ? h('p', { class: 'muted small', text: 'Locked: the customer started signing with this description. Add a staff note for anything new.' }) : null);
    }
    const err = errorBox();
    const done = h('p', { class: 'muted small', role: 'status' });
    const ed = conditionEditor(c.set ? c : null);
    const file = h('input', { type: 'file', accept: 'image/*', capture: 'environment', multiple: true });
    const save = h('button', { type: 'button', text: c.set ? 'Save condition' : 'Save condition', on: { click: async () => {
      err.textContent = ''; done.textContent = '';
      try { await api('PUT', `/signings/${s.id}/condition`, { condition: ed.value() }); done.textContent = 'Saved. The customer sees it before signing.'; } catch (e) { showError(err, e); }
    } } });
    const clear = c.set ? h('button', { type: 'button', class: 'secondary', text: 'Clear', on: { click: async () => {
      err.textContent = '';
      try { await api('PUT', `/signings/${s.id}/condition`, { condition: null }); showSigning(routeId); } catch (e) { showError(err, e); }
    } } }) : null;
    file.addEventListener('change', async () => {
      err.textContent = ''; done.textContent = '';
      const files = [...file.files];
      if (c.photos.length + files.length > PHOTO.max) { err.textContent = `A signing can hold at most ${PHOTO.max} photos.`; file.value = ''; return; }
      try {
        for (const f of files) { done.textContent = 'Adding photos...'; await uploadPhoto(s.id, await toJpeg(f)); }
        showSigning(routeId);
      } catch (e) { done.textContent = ''; showError(err, e); }
      file.value = '';
    });
    const remove = async (p) => {
      err.textContent = '';
      try { await api('DELETE', `/signings/${s.id}/photos/${p.id}`); showSigning(routeId); } catch (e) { showError(err, e); }
    };
    return h('section', { class: 'condition-panel' }, h('h2', { text: 'Device condition' }),
      h('p', { class: 'muted small', text: 'Write down how the device came in. The customer checks it and ticks a box before signing. It locks once the customer starts signing.' }),
      ed.node, h('div', { class: 'row' }, save, clear), err, done,
      h('h3', { text: `Photos (${c.photos.length} of ${PHOTO.max})` }),
      photoList(c.photos, photoUrl, remove),
      c.photos.length < PHOTO.max ? field('Add photos. They are made smaller here before upload.', file) : null);
  }

  // ---------- start up and sign in

  // What the staff app says after a single sign-on that did not work (codes from src/sso.js).
  const SSO_ERRORS = {
    'not-set-up': 'Single sign-on is not set up for this shop. Sign in with your email and password.',
    expired: 'That sign in took too long. Try again.',
    state: 'That sign in could not be matched to this browser. Try again from this page.',
    provider: 'Your sign in provider did not finish the sign in. Try again, or ask your admin to check Settings, Single sign-on.',
    denied: 'The sign in was cancelled at your provider.',
    token: 'The answer from your sign in provider did not pass the checks. Ask your admin to check Settings, Single sign-on.',
    'no-email': 'Your provider account has no email address this app can use. Ask your admin.',
    'email-not-verified': 'Your provider has not verified your email address. Ask your admin.',
    'no-account': 'There is no staff account with your email here. Ask your admin to add you in Settings, Staff.',
    inactive: 'Your staff account is turned off. Ask your admin.',
    'linked-elsewhere': 'Your staff account is linked to another provider account. Ask your admin to unlink it in Settings, Staff.',
    'too-many': 'Too many sign in attempts. Try again in a few minutes.',
  };
  // A single sign-on comes back with #sso-error=code or #two-factor=ticket. Read it once, then
  // clear it from the address bar so the ticket does not stay in the history.
  const ssoReturn = /^#(sso-error|two-factor)=(.+)$/.exec(location.hash);
  if (ssoReturn) history.replaceState(null, '', `${location.pathname}#/`);

  async function boot() {
    try {
      state.status = await api('GET', '/status');
    } catch (e) {
      screen('Cannot load OpenRepair Waivers', h('p', { text: e.message }));
      return;
    }
    document.getElementById('version').textContent = state.status.version || '';
    document.getElementById('shop-name').textContent = state.status.shop_name || '';
    if (state.status.setup_required) { showSetup(); return; }
    try { state.me = await api('GET', '/me'); } catch { state.me = null; }
    if (!state.me && ssoReturn && ssoReturn[1] === 'two-factor') { let t = ''; try { t = decodeURIComponent(ssoReturn[2]); } catch { t = ''; } showSecondStep(t); return; }
    if (!state.me) { showLogin(ssoReturn && ssoReturn[1] === 'sso-error' ? (SSO_ERRORS[ssoReturn[2]] || SSO_ERRORS.provider) : ''); return; }
    signedIn();
  }

  function signedIn() {
    menu.hidden = false;
    document.getElementById('who').hidden = false;
    document.getElementById('who-name').textContent = state.me.name || '';
    for (const a of menu.querySelectorAll('[data-role]')) a.hidden = !can(a.getAttribute('data-role'));
    route();
  }

  function signedOut() {
    menu.hidden = true;
    document.getElementById('who').hidden = true;
    panel.hidden = true;
  }

  function showSetup() {
    signedOut();
    const err = errorBox();
    const shop = h('input', { name: 'shop_name', autocomplete: 'organization', maxlength: 100 });
    const name = h('input', { name: 'name', autocomplete: 'name', required: true });
    const email = h('input', { name: 'email', type: 'email', autocomplete: 'email', required: true });
    const pass = h('input', { name: 'password', type: 'password', autocomplete: 'new-password', minlength: 8, required: true });
    const code = state.status.setup_code_required ? h('input', { name: 'setup_code', type: 'password', autocomplete: 'off', required: true }) : null;
    const form = h('form', { class: 'stack', on: { submit: async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      try {
        state.me = await api('POST', '/setup', { shop_name: shop.value, name: name.value, email: email.value, password: pass.value, setup_code: code ? code.value : undefined });
        state.status = await api('GET', '/status');
        document.getElementById('shop-name').textContent = state.status.shop_name || '';
        location.hash = '#/';
        signedIn();
      } catch (e) { showError(err, e); }
    } } },
    field('Shop name', shop), field('Your name', name), field('Email', email), field('Password', pass, 'At least 8 characters.'),
    code ? field('Setup code. You chose it when you deployed the app.', code) : null,
    h('p', { class: 'notice', text: 'The document templates in this app are a starting point, not legal advice. Have them checked by a qualified person where your shop operates before you use them.' }),
    err, h('button', { type: 'submit', text: 'Create my shop' }));
    screen('Set up OpenRepair Waivers', h('p', { text: 'You are the first person here, so you will be the admin. Enter your shop name, your name, an email and a password.' }), form);
  }

  function showLogin(message) {
    signedOut();
    const err = errorBox();
    if (typeof message === 'string') err.textContent = message;
    const sso = state.status && state.status.sso && state.status.sso.enabled ? state.status.sso : null;
    const email = h('input', { name: 'email', type: 'email', autocomplete: 'username', required: true });
    const pass = h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true });
    const form = h('form', { class: 'stack', on: { submit: async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      try {
        const r = await api('POST', '/login', { email: email.value, password: pass.value });
        pass.value = '';
        if (r && r.two_factor_required) return showSecondStep(r.ticket);
        state.me = r;
        signedIn();
      } catch (e) { showError(err, e); }
    } } }, field('Email', email), field('Password', pass), sso ? null : err, h('button', { type: 'submit', class: sso ? 'secondary' : null, text: sso ? 'Sign in with password' : 'Sign in' }));
    if (!sso) return screen('Sign in', form);
    screen('Sign in',
      h('p', null, h('a', { class: 'button', href: '/api/sso/start', text: sso.label })), err,
      h('p', { class: 'muted small', text: sso.required ? 'Your shop signs in with single sign-on. Only admins can still use a password.' : 'Or sign in with your email and password.' }),
      form);
  }
  // Second step for staff with two-step sign in on: a 6 digit code, or one recovery code.
  function showSecondStep(ticket) {
    const err = errorBox();
    const code = h('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 11, required: true, spellcheck: 'false' });
    const form = h('form', { class: 'stack', on: { submit: async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      try {
        state.me = await api('POST', '/login/two-factor', { ticket, code: code.value });
        signedIn();
      } catch (e) {
        showError(err, e);
        if (e.status === 401 && /timed out/i.test(e.message)) setTimeout(showLogin, 2500);
        code.value = ''; code.focus();
      }
    } } },
    field('Code from your authenticator app', code, 'The 6 digit code. Lost your phone? Enter one of your recovery codes instead.'),
    err, h('button', { type: 'submit', text: 'Sign in' }),
    h('p', null, h('button', { type: 'button', class: 'link', text: 'Start again', on: { click: showLogin } })));
    screen('Two-step sign in', form);
    code.focus();
  }

  document.getElementById('sign-out').addEventListener('click', async () => {
    try { await api('POST', '/logout', {}); } catch { /* signed out anyway */ }
    state.me = null;
    location.hash = '#/';
    showLogin();
  });

  // ---------- router

  function parseHash() {
    const raw = location.hash.replace(/^#/, '') || '/';
    const [p, qs] = raw.split('?');
    return { parts: p.split('/').filter(Boolean), query: new URLSearchParams(qs || '') };
  }

  function route() {
    if (!state.me) return;
    const { parts, query } = parseHash();
    const name = parts[0] || 'dashboard';
    for (const a of menu.querySelectorAll('a')) {
      if (a.getAttribute('data-nav') === name) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    panel.hidden = name !== 'dashboard';
    // Leaving the editor with changes keeps them as the draft.
    if (editor.dirty && editor.save && !(name === 'templates' && parts[1] === editor.slug)) {
      const save = editor.save; editor.dirty = false; editor.save = null;
      save().catch(() => { /* kept as last saved */ });
    }
    if (name === 'account') return showAccount();
    // The shop requires two-step sign in and this account has none yet: only the account page.
    if (state.me.two_factor_setup_required) { panel.hidden = true; return showAccount(); }
    if (name === 'dashboard') return showDashboard();
    if (name === 'new') return showNewSigning(query);
    if (name === 'expiring') return showExpiring(query);
    if (name === 'signings' && parts[1]) return showSigning(parts[1]);
    if (name === 'signings') return showSignings(query);
    if (name === 'templates' && parts[1]) return showEditor(parts[1]);
    if (name === 'templates') return showTemplates();
    if (name === 'kiosk') return showKiosk();
    if (name === 'settings' && can('admin')) return showSettings(parts[1] || 'shop');
    return screen('Page not found', h('p', null, h('a', { href: '#/', text: 'Back to the dashboard' })));
  }
  window.addEventListener('hashchange', route);

  function showLater(title, text) { screen(title, h('p', { text })); }

  // ---------- your account: two-step sign in (phase 4)
  function recoveryList(codes) {
    return [h('p', { class: 'notice', text: 'Save these recovery codes now, for example printed and kept in the shop safe. Each one signs you in once if you lose your phone. They are not shown again.' }),
      h('ul', { class: 'codes' }, codes.map((c) => h('li', null, h('code', { text: c }))))];
  }
  async function showAccount() {
    screen('Your account', h('p', { class: 'muted', text: 'Loading...' }));
    let tf;
    try { tf = await api('GET', '/me/two-factor'); } catch (e) { return screen('Your account', h('p', { class: 'error', text: e.message })); }
    const err = errorBox();
    const head = [h('p', null, `${state.me.name}, ${state.me.email}, ${state.me.role}.`), h('h2', { text: 'Two-step sign in' }),
      h('p', { class: 'muted small', text: 'With two-step sign in on, signing in needs your password and a 6 digit code from an authenticator app on your phone, so a leaked password alone cannot open the shop\'s records. Any app that supports time based codes works.' })];
    if (state.me.two_factor_setup_required) head.unshift(h('p', { class: 'notice', role: 'alert', text: 'Your shop requires two-step sign in. Turn it on below to continue.' }));
    if (!tf.enabled) {
      const begin = h('button', { type: 'button', text: 'Turn on two-step sign in', on: { click: async () => {
        err.textContent = '';
        let st;
        try { st = await api('POST', '/me/two-factor/start'); } catch (e) { return showError(err, e); }
        const img = h('img', { class: 'qr', alt: 'QR code to add this account to an authenticator app', width: 240, height: 240 });
        img.src = 'data:image/svg+xml,' + encodeURIComponent(window.QR.toSvg(st.otpauth_uri));
        const code = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true, pattern: '[0-9 ]{6,7}' });
        const form = h('form', { class: 'stack', on: { submit: async (ev) => {
          ev.preventDefault(); err.textContent = '';
          try {
            const out = await api('POST', '/me/two-factor/confirm', { code: code.value });
            state.me = await api('GET', '/me');
            screen('Two-step sign in is on', ...recoveryList(out.recovery_codes),
              h('p', null, h('a', { class: 'button', href: '#/', text: 'I saved them, continue' })));
          } catch (e) { showError(err, e); code.value = ''; code.focus(); }
        } } },
        h('ol', null,
          h('li', { text: 'Open your authenticator app and add an account by scanning this code.' }),
          h('li', { text: 'Type the 6 digit code the app shows, then press Turn on.' })),
        h('div', { class: 'qr-box' }, img),
        h('p', { class: 'muted small' }, 'Cannot scan? Enter this key in the app by hand: ', h('code', { text: st.secret.replace(/(.{4})/g, '$1 ').trim() })),
        field('Code from the app', code), err, h('button', { type: 'submit', text: 'Turn on' }));
        screen('Turn on two-step sign in', form);
        code.focus();
      } } });
      return screen('Your account', ...head, h('p', { text: 'Two-step sign in is off for your account.' }), err, begin);
    }
    const pw = h('input', { type: 'password', autocomplete: 'current-password', required: true });
    const offCode = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 11, required: true });
    const newCode = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true });
    const renew = h('form', { class: 'stack', on: { submit: async (ev) => {
      ev.preventDefault(); err.textContent = '';
      try { const out = await api('POST', '/me/two-factor/recovery-codes', { code: newCode.value }); screen('New recovery codes', ...recoveryList(out.recovery_codes), h('p', null, h('a', { class: 'button', href: '#/account', text: 'Done' }))); } catch (e) { showError(err, e); }
    } } }, h('h3', { text: 'New recovery codes' }), field('Current code from the app', newCode, 'Your old recovery codes stop working.'), h('button', { type: 'submit', class: 'secondary', text: 'Make new codes' }));
    const off = tf.required ? h('p', { class: 'muted small', text: 'Your shop requires two-step sign in, so it stays on. If you lose your phone, use a recovery code or ask an admin to reset it.' })
      : h('form', { class: 'stack', on: { submit: async (ev) => {
        ev.preventDefault(); err.textContent = '';
        try { await api('POST', '/me/two-factor/disable', { password: pw.value, code: offCode.value }); state.me = await api('GET', '/me'); showAccount(); } catch (e) { showError(err, e); }
      } } }, h('h3', { text: 'Turn off' }), field('Password', pw), field('Code from the app, or a recovery code', offCode), h('button', { type: 'submit', class: 'danger', text: 'Turn off two-step sign in' }));
    screen('Your account', ...head,
      h('p', { text: `Two-step sign in is on since ${dayText(tf.enabled_at)}. Recovery codes left: ${tf.recovery_codes_left} of 10.` }),
      tf.recovery_codes_left <= 3 ? h('p', { class: 'notice', text: 'You are running low on recovery codes. Make new ones below.' }) : null,
      err, renew, off);
  }

  // ---------- dashboard

  async function showDashboard() {
    screen('Dashboard', h('p', { class: 'muted', text: 'Loading...' }));
    const start = new Date(); start.setHours(0, 0, 0, 0);
    let d;
    try { d = await api('GET', `/dashboard?day_start=${encodeURIComponent(start.toISOString())}`); } catch (e) { return screen('Dashboard', h('p', { class: 'error', text: e.message })); }
    const tile = (n, label, href) => h('a', { class: 'tile', href }, h('span', { class: 'tile-n', text: String(n) }), h('span', { text: label }));
    const list = d.waiting_list.length
      ? h('ul', { class: 'plain' }, d.waiting_list.map((s) => h('li', null,
        h('a', { href: `#/signings/${s.id}`, text: s.customer.name }), ' ', h('span', { class: 'muted', text: `${s.template_name}, since ${when(s.sent_at || s.created_at)}` }))))
      : h('p', { class: 'muted', text: 'Nothing is waiting. Start a new signing when a customer drops off a device.' });
    screen('Dashboard',
      h('div', { class: 'tiles' },
        tile(d.signed_today, 'Signed today', '#/signings?status=signed'),
        tile(d.waiting, 'Waiting to be signed', '#/signings?status=waiting'),
        tile(d.expired_this_week, 'Links expired this week', '#/signings?status=expired'),
        tile(d.running_out_soon ?? 0, 'Signatures running out in 14 days', '#/expiring?days=14')),
      h('h2', { text: 'Waiting to be signed' }), list,
      h('p', null, h('a', { class: 'button', href: '#/new', text: 'New signing' })));
  }

  // The parts supplier panel. The search address comes from /api/supplier, which serves the fixed
  // values in src/supplier.js. Nothing is sent anywhere until the person presses the button.
  (function supplierPanel() {
    const form = document.getElementById('supplier-search');
    let searchUrl = null;
    fetch('/api/supplier').then((r) => (r.ok ? r.json() : null)).then((s) => { if (s) searchUrl = s.search_url; }).catch(() => {});
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = form.q.value.trim();
      if (!q || !searchUrl) return;
      window.open(searchUrl.replace('{query}', encodeURIComponent(q.slice(0, 200))), '_blank', 'noopener');
    });
  })();

  // ---------- templates

  async function loadTemplates() {
    if (!state.templates) state.templates = await api('GET', '/templates');
    return state.templates;
  }

  const LEGAL_NOTICE = 'These templates are a starting point, not legal advice. We do not claim they are valid in any place. Have them checked by a qualified person where your shop operates.';

  async function showTemplates() {
    let t;
    try { t = await api('GET', '/templates?archived=1'); } catch (e) { return screen('Templates', h('p', { class: 'error', text: e.message })); }
    const err = errorBox();
    const edit = can('manager');
    const rows = (t.templates || []).map((x) => h('tr', null,
      h('td', null, h('a', { href: `#/templates/${encodeURIComponent(x.slug)}`, text: x.name })),
      h('td', { text: x.active_version ? `Version ${x.active_version}` : 'Not published' }),
      h('td', { text: x.published_at ? dayText(x.published_at) : '' }),
      h('td', { text: (x.archived ? 'Archived' : 'In use') + (x.draft_saved_at ? ', draft saved' : '') }),
      edit ? h('td', null, h('div', { class: 'row' },
        h('a', { class: 'button secondary', href: `#/templates/${encodeURIComponent(x.slug)}`, text: 'Edit' }),
        h('button', { type: 'button', class: 'secondary', text: x.archived ? 'Bring back' : 'Archive', on: { click: async () => {
          err.textContent = '';
          try { await api('PUT', `/templates/${encodeURIComponent(x.slug)}`, { archived: !x.archived }); state.templates = null; showTemplates(); } catch (e) { showError(err, e); }
        } } }))) : null));
    screen('Templates',
      h('p', { class: 'notice', text: LEGAL_NOTICE }),
      edit ? h('p', null, h('a', { class: 'button', href: '#/templates/new', text: 'New template' })) : null,
      err,
      h('div', { class: 'scroll' }, h('table', null, h('thead', null, h('tr', null, ['Name', 'Current version', 'Last published', 'Status', edit ? 'Actions' : null].filter(Boolean).map((c) => h('th', { scope: 'col', text: c })))), h('tbody', null, rows))),
      edit ? null : h('p', { class: 'muted', text: 'Managers and admins can edit templates. Open a template to see what customers will read.' }));
  }

  // ---------- template editor (MVP item 8)
  //
  // The editor works on a plain copy of the blocks. Save draft keeps it in the shop's database as a
  // staff only draft; Publish new version runs every save rule on the server and makes the next
  // immutable version. Nothing here is ever written as HTML.

  // Same list as PLACEHOLDERS in src/templates.js; test/template-editor.test.js keeps them equal.
  const PLACEHOLDERS = [
    ['shop.name', 'Shop name'], ['customer.name', 'Customer name'], ['device.make', 'Device make'], ['device.model', 'Device model'],
    ['device.serial', 'Serial or IMEI'], ['ticket.number', 'Ticket number'], ['date', 'Date'],
  ];
  const BLOCK_MENU = [
    ['heading', 'Heading'], ['paragraph', 'Paragraph'], ['clause', 'Numbered point'], ['field', 'Shop field'], ['signature', 'Signature'],
  ];
  const BLOCK_NAME = Object.fromEntries(BLOCK_MENU);
  const editor = { dirty: false, slug: null, save: null };

  window.addEventListener('beforeunload', (e) => { if (editor.dirty) { e.preventDefault(); e.returnValue = ''; } });

  function newId(blocks, prefix) {
    const used = new Set(blocks.map((b) => b.id).filter(Boolean));
    let i = 1;
    while (used.has(`${prefix}_${i}`)) i++;
    return `${prefix}_${i}`;
  }

  function newBlock(type, blocks) {
    if (type === 'heading') return { type, text: '' };
    if (type === 'paragraph') return { type, text: '' };
    if (type === 'clause') return { type, id: newId(blocks, 'point'), text: '', ack: 'checkbox', required: true };
    if (type === 'field') return { type, id: newId(blocks, 'field'), label: '', kind: 'text', filled_by: 'shop', required: false, value: null, options: [] };
    return { type: 'signature', id: newId(blocks, 'signature'), label: 'Customer signature', typed_name_required: true };
  }

  // Text with every {{placeholder}} shown as a readable stand in. The shop name is filled in.
  function previewText(text, blocks) {
    const fields = Object.fromEntries(blocks.filter((b) => b.type === 'field').map((b) => [b.id, b]));
    return String(text || '').replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (all, name) => {
      if (name === 'shop.name') return (state.status && state.status.shop_name) || '[Shop name]';
      const fixed = PLACEHOLDERS.find(([k]) => k === name);
      if (fixed) return `[${fixed[1]}]`;
      if (name.startsWith('field.') && fields[name.slice(6)]) {
        const f = fields[name.slice(6)];
        if (f.filled_by === 'shop' && f.value !== null && f.value !== undefined && f.value !== '') return String(f.value);
        return `[${f.label || name.slice(6)}]`;
      }
      return all;
    });
  }

  function previewBlocks(blocks) {
    const out = [];
    const points = blocks.filter((b) => b.type === 'clause').length;
    let n = 0;
    for (const b of blocks) {
      if (b.show_if && b.show_if.field) out.push(h('p', { class: 'muted small show-if-note', text: `[${conditionText(b.show_if, blocks)}]` }));
      if (b.type === 'heading') out.push(h('h2', { text: previewText(b.text, blocks) }));
      else if (b.type === 'paragraph') out.push(h('p', { class: 'pre', text: previewText(b.text, blocks) }));
      else if (b.type === 'clause') {
        n++;
        const mark = b.ack === 'initials' ? h('input', { disabled: true, class: 'initials', 'aria-label': 'Initials', placeholder: 'Initials' })
          : b.ack === 'checkbox' ? h('input', { type: 'checkbox', disabled: true, 'aria-label': 'I agree' }) : null;
        out.push(h('div', { class: 'preview-point' }, mark, h('p', { class: 'pre' }, h('strong', { text: `Point ${n} of ${points}${b.required ? '' : ' (optional)'}. ` }), previewText(b.text, blocks))));
      } else if (b.type === 'field') {
        const label = previewText(b.label, blocks) + (b.required ? '' : ' (optional)');
        let shown;
        if (b.filled_by === 'shop') shown = h('p', { text: b.value === null || b.value === undefined || b.value === '' ? '[Not filled in yet]' : String(b.value) });
        else if (b.filled_by === 'staff') shown = h('p', { class: 'muted', text: '[Filled in by staff for each signing]' });
        else if (b.kind === 'choice') shown = h('select', { disabled: true }, (b.options || []).map((o) => h('option', { text: o })));
        else shown = h('input', { disabled: true, type: b.kind === 'number' ? 'number' : b.kind === 'date' ? 'date' : 'text' });
        out.push(h('div', { class: 'field' }, h('span', { class: 'label', text: label }), shown));
      } else if (b.type === 'signature') {
        out.push(h('div', { class: 'preview-sign' }, h('p', { text: previewText(b.label, blocks) }), h('div', { class: 'pad', 'aria-label': 'Signature area' }),
          b.typed_name_required ? h('input', { disabled: true, placeholder: 'Type your full name' }) : null));
      }
    }
    return out;
  }

  // The fields a text box can insert: the fixed list, then this template's own fields.
  function placeholderPicker(blocks, target, onChange) {
    const sel = h('select', { class: 'insert', 'aria-label': 'Insert a field' }, h('option', { value: '', text: 'Insert a field' }),
      PLACEHOLDERS.map(([k, label]) => h('option', { value: `{{${k}}}`, text: label })),
      blocks.filter((b) => b.type === 'field' && b.id).map((b) => h('option', { value: `{{field.${b.id}}}`, text: `Field: ${b.label || b.id}` })));
    sel.addEventListener('change', () => {
      if (!sel.value) return;
      const at = target.selectionStart ?? target.value.length;
      target.value = target.value.slice(0, at) + sel.value + target.value.slice(target.selectionEnd ?? at);
      target.focus();
      const pos = at + sel.value.length;
      target.setSelectionRange(pos, pos);
      sel.value = '';
      onChange(target.value);
    });
    return sel;
  }

  async function showEditor(ref) {
    if (editor.dirty && editor.save) { try { await editor.save(); } catch { /* the draft stays as last saved */ } }
    editor.dirty = false; editor.save = null;
    const isNew = ref === 'new';
    let t = null; let draft = null;
    if (!isNew) {
      try {
        t = await api('GET', `/templates/${encodeURIComponent(ref)}`);
        if (can('manager')) draft = (await api('GET', `/templates/${encodeURIComponent(ref)}/draft`)).draft;
      } catch (e) { return screen('Template', h('p', { class: 'error', text: e.message })); }
    }
    if (!can('manager')) {
      return screen(t.template.name, h('p', { class: 'notice', text: LEGAL_NOTICE }),
        h('p', { class: 'muted', text: `Version ${t.template.active_version}. This is what customers read. Managers and admins can edit it.` }),
        h('div', { class: 'preview' }, previewBlocks((t.active && t.active.blocks) || [])),
        h('p', null, h('a', { href: '#/templates', text: 'Back to templates' })));
    }

    const ed = {
      blocks: JSON.parse(JSON.stringify(draft ? draft.blocks : isNew ? [newBlock('heading', []), newBlock('paragraph', []), newBlock('signature', [])] : t.active.blocks)),
      note: draft ? draft.editor_note || '' : (t && t.active && t.active.editor_note) || '',
      language: (draft && draft.language) || (t && t.template.language) || 'en',
    };
    editor.slug = isNew ? null : t.template.slug;
    const err = errorBox();
    const status = h('p', { class: 'muted small', role: 'status' });
    const list = h('ol', { class: 'blocks' });
    const nameInput = isNew ? h('input', { maxlength: 100, required: true, autocomplete: 'off' }) : null;
    const noteInput = h('textarea', { rows: 3, maxlength: 2000 });
    noteInput.value = ed.note;
    const preview = h('section', { class: 'preview', hidden: true, 'aria-label': 'Preview as customer' });
    const touch = () => { editor.dirty = true; status.textContent = 'Changes not saved yet.'; };
    noteInput.addEventListener('input', () => { ed.note = noteInput.value; touch(); });
    // The language of the template text. The customer sign page, its buttons and the consent step
    // follow it (phase 4); a language that has no sign page wording yet gets the English sign page.
    const langOptions = SIGN_LANGUAGES.map(([v, l]) => [v, l]);
    if (!SIGN_LANGUAGES.some(([v]) => v === ed.language)) langOptions.push([ed.language, signLanguageOf(ed.language) ? `${ed.language} (sign page in ${signLanguageOf(ed.language)[1]})` : `${ed.language} (sign page in English)`]);
    const langSelect = h('select', { id: 'template-language' }, langOptions.map(([v, l]) => h('option', { value: v, text: l, selected: v === ed.language })));
    langSelect.addEventListener('change', () => { ed.language = langSelect.value; touch(); });
    const langField = h('div', { class: 'field' }, h('label', { for: 'template-language', text: 'Language of this template' }), langSelect,
      h('p', { class: 'muted small', text: 'The customer sign page, its buttons and the consent step use this language. Write the template text in the same language. The translated sign page wording is a starting point: have someone who speaks the language well read it before you use it.' }));

    function input(tag, attrs, value, set) {
      const el = h(tag, attrs);
      el.value = value === null || value === undefined ? '' : String(value);
      el.addEventListener('input', () => { set(el.value); touch(); });
      return el;
    }
    function checkbox(label, value, set) {
      const box = h('input', { type: 'checkbox', checked: !!value });
      box.addEventListener('change', () => { set(box.checked); touch(); });
      return h('label', { class: 'choice' }, box, ' ', label);
    }
    function select(label, options, value, set, after) {
      const el = h('select', null, options.map(([v, l]) => h('option', { value: v, text: l, selected: v === value })));
      el.addEventListener('change', () => { set(el.value); touch(); if (after) after(); });
      return field(label, el);
    }

    function blockCard(b, i) {
      const total = ed.blocks.length;
      const move = (to) => { const [x] = ed.blocks.splice(i, 1); ed.blocks.splice(to, 0, x); touch(); draw(); list.children[to]?.querySelector('button')?.focus(); };
      const tools = h('div', { class: 'row tools' },
        h('button', { type: 'button', class: 'secondary small-btn', disabled: i === 0, 'aria-label': `Move block ${i + 1} up`, text: 'Up', on: { click: () => move(i - 1) } }),
        h('button', { type: 'button', class: 'secondary small-btn', disabled: i === total - 1, 'aria-label': `Move block ${i + 1} down`, text: 'Down', on: { click: () => move(i + 1) } }),
        h('button', { type: 'button', class: 'secondary small-btn', 'aria-label': `Remove block ${i + 1}`, text: 'Remove', on: { click: () => { ed.blocks.splice(i, 1); touch(); draw(); } } }));
      const body = [];
      const textBox = (multi, max) => {
        const el = input(multi ? 'textarea' : 'input', multi ? { rows: 3, maxlength: max } : { maxlength: max }, b.text, (v) => { b.text = v; });
        return h('div', { class: 'field' }, h('label', { text: 'Text', for: (el.id = `b${i}-text`) }), el, placeholderPicker(ed.blocks, el, (v) => { b.text = v; touch(); }));
      };
      const idBox = () => field('Short name, used in records and exports', input('input', { maxlength: 40, autocomplete: 'off', spellcheck: 'false' }, b.id, (v) => { b.id = v; }));
      if (b.type === 'heading') body.push(textBox(false, 200));
      if (b.type === 'paragraph') body.push(textBox(true, 4000));
      if (b.type === 'clause') {
        body.push(textBox(true, 2000),
          select('How the customer marks it', [['checkbox', 'Tick box'], ['initials', 'Initials'], ['none', 'Nothing to mark']], b.ack || 'checkbox', (v) => { b.ack = v; }),
          checkbox('Required before signing', b.required, (v) => { b.required = v; }), idBox());
      }
      if (b.type === 'field') {
        const opts = input('textarea', { rows: 3 }, (b.options || []).join('\n'), (v) => { b.options = v.split('\n').map((x) => x.trim()).filter(Boolean); });
        const optsBox = field('Choices, one per line', opts);
        const value = input('input', { maxlength: 500 }, b.value, (v) => { b.value = b.kind === 'number' && /^-?\d+$/.test(v.trim()) ? Number(v.trim()) : v; hint.hidden = !!v; });
        const valueBox = field('Your value', value);
        const hint = h('p', { class: 'hint', text: 'Fill in your own prices, periods and terms. The starter text leaves them blank on purpose.', hidden: !(b.filled_by === 'shop' && (b.value === null || b.value === undefined || b.value === '')) });
        const sync = () => {
          optsBox.hidden = b.kind !== 'choice';
          valueBox.hidden = b.filled_by !== 'shop';
          hint.hidden = !(b.filled_by === 'shop' && (b.value === null || b.value === undefined || b.value === ''));
          if (b.filled_by !== 'shop') b.value = null;
          if (b.kind !== 'choice') b.options = [];
        };
        body.push(field('Label', input('input', { maxlength: 200 }, b.label, (v) => { b.label = v; })),
          select('Filled in by', [['shop', 'The shop, once, here'], ['staff', 'Staff, for each signing'], ['customer', 'The customer, on the sign page']], b.filled_by || 'staff', (v) => { b.filled_by = v; }, sync),
          select('Kind', [['text', 'Text'], ['number', 'Whole number'], ['date', 'Date'], ['choice', 'Choice']], b.kind || 'text', (v) => { b.kind = v; }, sync),
          optsBox, valueBox, hint, checkbox('Required', b.required, (v) => { b.required = v; }), idBox());
        sync();
      }
      if (b.type === 'signature') {
        body.push(field('Label', input('input', { maxlength: 200 }, b.label, (v) => { b.label = v; })),
          checkbox('Ask for the typed full name too', b.typed_name_required !== false, (v) => { b.typed_name_required = v; }), idBox());
      } else body.push(conditionBox(b, i));
      return h('li', { class: 'block' }, h('div', { class: 'row block-head' }, h('strong', { text: `${i + 1}. ${BLOCK_NAME[b.type] || b.type}` }), tools), ...body);
    }

    // Show only when (phase 4): the block is shown only for some answers to an earlier staff or
    // customer field. A staff field can only depend on another staff field.
    function conditionBox(b, i) {
      const candidates = ed.blocks.slice(0, i).filter((f) => f.type === 'field' && f.id && f.filled_by !== 'shop'
        && !(b.type === 'field' && (b.filled_by || 'staff') === 'staff' && f.filled_by !== 'staff'));
      const wrap = h('fieldset', { class: 'show-if' });
      const on = h('input', { type: 'checkbox', checked: !!b.show_if });
      const fieldSel = h('select', { 'aria-label': 'Field it depends on' }, candidates.map((f) => h('option', { value: f.id, text: f.label || f.id })));
      const opSel = h('select', { 'aria-label': 'Condition' }, SHOW_OPS.map(([v, l]) => h('option', { value: v, text: l })));
      const valuesBox = h('div', { class: 'show-if-values' });
      const summary = h('p', { class: 'muted small' });
      const parts = h('div', { class: 'row show-if-row' }, fieldSel, opSel);
      function current() { return candidates.find((f) => f.id === fieldSel.value); }
      function drawValues() {
        const f = current();
        valuesBox.replaceChildren();
        if (!f || !b.show_if || !['is', 'is_not'].includes(b.show_if.op)) { summary.textContent = b.show_if && f ? conditionText(b.show_if, ed.blocks) : ''; return; }
        if (f.kind === 'choice') {
          for (const o of f.options || []) {
            const box = h('input', { type: 'checkbox', checked: (b.show_if.values || []).includes(o) });
            box.addEventListener('change', () => {
              const set = new Set(b.show_if.values || []);
              if (box.checked) set.add(o); else set.delete(o);
              b.show_if.values = (f.options || []).filter((x) => set.has(x));
              touch(); summary.textContent = conditionText(b.show_if, ed.blocks);
            });
            valuesBox.append(h('label', { class: 'choice' }, box, ' ', o));
          }
        } else if (f.kind === 'number') {
          valuesBox.append(field('Numbers, separated by commas', input('input', { inputmode: 'numeric', autocomplete: 'off' }, (b.show_if.values || []).join(', '), (v) => {
            b.show_if.values = v.split(',').map((x) => x.trim()).filter(Boolean).map((x) => (/^-?\d+$/.test(x) ? Number(x) : x));
            summary.textContent = conditionText(b.show_if, ed.blocks);
          })));
        } else valuesBox.append(h('p', { class: 'hint', text: 'For a text or date field, pick has an answer or has no answer.' }));
        summary.textContent = conditionText(b.show_if, ed.blocks);
      }
      function sync() {
        parts.hidden = !b.show_if; valuesBox.hidden = !b.show_if;
        if (b.show_if) {
          if (!candidates.some((f) => f.id === b.show_if.field)) b.show_if.field = candidates[0] ? candidates[0].id : '';
          fieldSel.value = b.show_if.field; opSel.value = b.show_if.op || 'is';
        }
        drawValues();
      }
      on.addEventListener('change', () => {
        b.show_if = on.checked ? { field: candidates[0] ? candidates[0].id : '', op: 'is', values: [] } : undefined;
        if (!on.checked) delete b.show_if;
        touch(); sync();
      });
      fieldSel.addEventListener('change', () => { b.show_if.field = fieldSel.value; b.show_if.values = []; touch(); drawValues(); });
      opSel.addEventListener('change', () => { b.show_if.op = opSel.value; if (!['is', 'is_not'].includes(opSel.value)) b.show_if.values = []; touch(); drawValues(); });
      if (!candidates.length) {
        if (b.show_if) wrap.append(h('p', { class: 'hint', text: 'This block depends on a field that is no longer placed before it. Move the field up or remove the condition.' }));
        else return h('p', { class: 'muted small', text: 'Show only when: add a staff or customer field above this block to show it only for some answers.' });
      }
      wrap.append(h('legend', { text: 'Show only when' }), h('label', { class: 'choice' }, on, ' ', 'Show this block only for some answers'), parts, valuesBox, summary);
      sync();
      return wrap;
    }

    function draw() { list.replaceChildren(...ed.blocks.map(blockCard)); }

    const addMenu = h('div', { class: 'row add-menu', role: 'group', 'aria-label': 'Add a block' },
      BLOCK_MENU.map(([type, label]) => h('button', { type: 'button', class: 'secondary', text: label, on: { click: () => {
        ed.blocks.push(newBlock(type, ed.blocks)); touch(); draw();
        list.lastElementChild?.querySelector('input, textarea')?.focus();
      } } })));

    // What is sent to the server: the blocks as edited, with empty optional parts left out.
    const payload = () => ({ blocks: ed.blocks.map((b) => {
      const c = { ...b };
      if (c.type === 'field') { if (c.kind !== 'choice') delete c.options; if (c.value === '' || c.value === null) delete c.value; }
      if (!c.show_if) delete c.show_if;
      else if (!['is', 'is_not'].includes(c.show_if.op)) c.show_if = { field: c.show_if.field, op: c.show_if.op };
      return c;
    }), language: ed.language || 'en', editor_note: ed.note || undefined });

    async function saveDraft() {
      await api('PUT', `/templates/${encodeURIComponent(editor.slug)}/draft`, payload());
      editor.dirty = false;
      state.templates = null;
      status.textContent = `Draft saved at ${new Date().toLocaleTimeString()}. Customers still get version ${t.template.active_version} until you publish.`;
    }
    if (!isNew) editor.save = saveDraft;

    const showPreview = async () => {
      err.textContent = '';
      preview.replaceChildren(h('h2', { text: 'Preview as customer' }),
        h('p', { class: 'muted small', text: 'Fields in square brackets are filled in for each signing.' }), ...previewBlocks(ed.blocks),
        h('button', { type: 'button', class: 'secondary', text: 'Back to editing', on: { click: () => { preview.hidden = true; list.hidden = false; addMenu.hidden = false; } } }));
      preview.hidden = false; list.hidden = true; addMenu.hidden = true;
      preview.querySelector('h2').setAttribute('tabindex', '-1');
      preview.querySelector('h2').focus();
      try { await api('POST', '/templates/check', payload()); } catch (e) { showError(err, e); }
    };

    const confirmBox = h('dialog', { 'aria-labelledby': 'publish-title' });
    document.body.querySelectorAll('dialog.publish').forEach((d) => d.remove());
    confirmBox.className = 'publish';
    document.body.append(confirmBox);

    async function publish() {
      err.textContent = '';
      if (isNew && !nameInput.value.trim()) { err.textContent = 'Give the template a name.'; nameInput.focus(); return; }
      try { await api('POST', '/templates/check', payload()); } catch (e) { showError(err, e); return; }
      const version = isNew ? 1 : (t.template.active_version || 0) + 1;
      const confirmErr = errorBox();
      const go = h('button', { type: 'button', text: 'Publish', on: { click: async () => {
        confirmErr.textContent = '';
        try {
          const r = isNew
            ? await api('POST', '/templates', { name: nameInput.value, ...payload() })
            : await api('POST', `/templates/${encodeURIComponent(editor.slug)}/versions`, payload());
          editor.dirty = false;
          state.templates = null;
          confirmBox.close();
          const slug = r.template.slug;
          if (location.hash === `#/templates/${slug}`) showEditor(slug); else location.hash = `#/templates/${slug}`;
        } catch (e) { showError(confirmErr, e); }
      } } });
      confirmBox.replaceChildren(h('h2', { id: 'publish-title', text: `Publish version ${version}?` }),
        h('p', { text: 'New signings will use it. Documents already signed keep the version they were signed with.' }), confirmErr,
        h('div', { class: 'row' }, go, h('button', { type: 'button', class: 'secondary', text: 'Cancel', on: { click: () => confirmBox.close() } })));
      if (typeof confirmBox.showModal === 'function') confirmBox.showModal(); else confirmBox.setAttribute('open', '');
      go.focus();
    }

    const buttons = h('div', { class: 'row' },
      h('button', { type: 'button', class: 'secondary', text: 'Preview as customer', on: { click: showPreview } }),
      isNew ? null : h('button', { type: 'button', class: 'secondary', text: 'Save draft', on: { click: async () => { err.textContent = ''; try { await saveDraft(); } catch (e) { showError(err, e); } } } }),
      h('button', { type: 'button', text: 'Publish new version', on: { click: publish } }));

    const discard = draft ? h('p', { class: 'small' }, h('button', { type: 'button', class: 'link', text: 'Discard the draft and go back to the published version', on: { click: async () => {
      try { await api('DELETE', `/templates/${encodeURIComponent(editor.slug)}/draft`); editor.dirty = false; showEditor(editor.slug); } catch (e) { showError(err, e); }
    } } })) : null;

    // Staff side column, outside the document. The parts link is shown only beside the parts
    // quality acknowledgement template; it comes from index.html, never from template text.
    const side = h('aside', { class: 'editor-side', 'aria-label': 'Help' },
      h('h2', { text: 'Add a block' }), addMenu,
      h('p', { class: 'muted small', text: 'Text is plain text. Use Insert a field under a text box to add the customer name, device or one of your fields.' }));
    if (!isNew && t.template.kind === 'parts-quality') {
      side.append(document.getElementById('tpl-parts-link').content.cloneNode(true));
    }

    // How long a signature counts (phase 4, see docs/VALIDITY.md). A shop setting on the template,
    // saved on its own: it is not part of the text the customer signs.
    let validityBox = null;
    if (!isNew) {
      const v = t.template.validity || {};
      const vErr = errorBox();
      const vDone = h('p', { class: 'muted small', role: 'status' });
      const days = h('input', { type: 'number', min: 1, max: 3650, step: 1, inputmode: 'numeric' });
      days.value = v.valid_days ?? '';
      const from = h('input', { type: 'date' });
      from.value = v.valid_from || '';
      const onNew = h('input', { type: 'checkbox' });
      onNew.checked = !!v.resign_on_new_version;
      validityBox = h('section', { class: 'card stack validity', 'aria-labelledby': 'validity-title' },
        h('h2', { id: 'validity-title', text: 'How long a signature counts' }),
        h('p', { class: 'muted small', text: 'Used to tell staff when a returning customer should sign again. Your choice, not part of the text the customer signs, and not legal advice. Leave everything empty to decide each time.' }),
        field('Counts for this many days after signing (empty for no time limit)', days),
        field('Ask again for signatures made before this date (empty for none)', from),
        h('label', { class: 'choice' }, onNew, ' Ask again when a new version of this template is published'),
        vErr, vDone,
        h('p', { class: 'small' }, h('a', { href: `#/expiring?template=${encodeURIComponent(t.template.slug)}`, text: 'See signed copies of this template that run out soon' })),
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'secondary', text: 'Save rule', on: { click: async () => {
          vErr.textContent = ''; vDone.textContent = '';
          try {
            await api('PUT', `/templates/${encodeURIComponent(editor.slug)}/validity`, {
              valid_days: days.value === '' ? null : Number(days.value), valid_from: from.value || null, resign_on_new_version: onNew.checked,
            });
            state.templates = null;
            saved(vDone, 'Rule saved. It applies to every signed copy of this template from now on.');
          } catch (e) { showError(vErr, e); }
        } } })));
    }

    const where = isNew ? 'New template' : `${t.template.name}`;
    screen(where,
      h('p', { class: 'notice', text: LEGAL_NOTICE }),
      isNew ? null : h('p', { class: 'muted', text: draft ? `Editing a draft saved by ${draft.saved_by} on ${when(draft.saved_at)}. Customers get version ${t.template.active_version} until you publish.` : `Editing a copy of version ${t.template.active_version}. Customers get version ${t.template.active_version} until you publish.` }),
      discard,
      h('div', { class: 'editor' },
        h('div', { class: 'editor-main' },
          isNew ? field('Template name', nameInput) : null,
          list, preview, langField,
          field('Note for staff. Never shown to customers.', noteInput),
          err, buttons, status, validityBox),
        side),
      h('p', null, h('a', { href: '#/templates', text: 'Back to templates' })));
    draw();
  }

  // ---------- new signing

  const VALIDITY_CLASS = { valid: 'ok', resign: 'warn', no_rule: '', none: '' };
  function onFileView(r) {
    const out = [];
    const f = r.for_template;
    if (f) {
      out.push(h('p', { class: `on-file-main ${VALIDITY_CLASS[f.state] || ''}` }, f.message,
        f.signing_id ? ' ' : null,
        f.signing_id ? h('a', { href: `#/signings/${f.signing_id}`, text: `Open the copy signed by ${f.customer_name}` }) : null));
    }
    const others = r.results.filter((x) => !f || x.template.slug !== f.template.slug);
    if (others.length) {
      out.push(h('p', { class: 'muted small', text: 'Also on file for this customer:' }),
        h('ul', { class: 'plain small' }, others.map((x) => h('li', null, x.message, ' ', h('a', { href: `#/signings/${x.signing_id}`, text: `Open (${x.customer_name})` })))));
    }
    return out;
  }

  async function showNewSigning(query = new URLSearchParams()) {
    let t;
    try { t = await loadTemplates(); } catch (e) { return screen('New signing', h('p', { class: 'error', text: e.message })); }
    const usable = (t.templates || []).filter((x) => !x.archived && x.active_version);
    const err = errorBox();
    const doc = h('select', { name: 'template', required: true }, usable.map((x) => h('option', { value: x.slug, text: x.name })));
    const staffBox = h('div', { class: 'stack' });
    const inputs = {
      name: h('input', { required: true, maxlength: 100, autocomplete: 'off' }),
      phone: h('input', { type: 'tel', maxlength: 40, autocomplete: 'off' }),
      email: h('input', { type: 'email', maxlength: 200, autocomplete: 'off' }),
      make: h('input', { maxlength: 100 }), model: h('input', { maxlength: 100 }), serial: h('input', { maxlength: 100 }),
      ticket: h('input', { maxlength: 40 }),
    };
    let staffFields = [];

    async function loadStaffFields() {
      staffBox.replaceChildren();
      staffFields = [];
      if (!doc.value) return;
      try {
        const full = await api('GET', `/templates/${encodeURIComponent(doc.value)}`);
        for (const b of (full.active && full.active.blocks) || []) {
          if (b.type !== 'field' || b.filled_by !== 'staff') continue;
          let input;
          if (b.kind === 'choice') input = h('select', { required: b.required }, h('option', { value: '', text: 'Choose' }), b.options.map((o) => h('option', { value: o, text: o })));
          else input = h('input', { type: b.kind === 'date' ? 'date' : b.kind === 'number' ? 'number' : 'text', required: b.required, maxlength: 500 });
          const wrap = field(b.label + (b.required ? '' : ' (optional)'), input);
          staffFields.push({ id: b.id, kind: b.kind, required: b.required, show_if: b.show_if || null, input, wrap, shown: true });
          input.addEventListener('input', staffConditions);
          input.addEventListener('change', staffConditions);
          staffBox.append(wrap);
        }
        staffConditions();
      } catch (e) { showError(err, e); }
    }
    doc.addEventListener('change', loadStaffFields);

    // A staff field with a condition (phase 4) shows only for some answers to an earlier staff field.
    function staffConditions() {
      const hidden = new Set();
      for (const f of staffFields) {
        let shown = true;
        if (f.show_if) {
          const dep = staffFields.find((x) => x.id === f.show_if.field);
          const v = dep ? (dep.kind === 'number' && /^-?\d+$/.test(dep.input.value.trim()) ? String(Number(dep.input.value.trim())) : dep.input.value.trim()) : '';
          shown = !!dep && !hidden.has(dep.id) && showIfMet(f.show_if, v);
        }
        if (!shown) hidden.add(f.id);
        f.shown = shown;
        f.wrap.hidden = !shown;
        f.input.required = shown && !!f.required;
      }
    }

    // Sign again (from Running out soon or a record): fill the form from an earlier signing, read
    // by its id, so no customer details travel in the address.
    const again = /^\d+$/.test(query.get('again') || '') ? query.get('again') : null;
    let againSigners = [];
    if (again) {
      try {
        const old = (await api('GET', `/signings/${again}`)).signing;
        if (usable.some((x) => x.slug === old.template.slug)) doc.value = old.template.slug;
        inputs.name.value = old.customer.name || '';
        inputs.phone.value = old.customer.phone || '';
        inputs.email.value = old.customer.email || '';
        inputs.make.value = old.device.make || '';
        inputs.model.value = old.device.model || '';
        againSigners = (old.other_signers || []).map((x) => ({ role: x.role, name: x.name }));
      } catch { /* start empty */ }
    }

    // Returning customer (phase 4, see docs/VALIDITY.md): what this customer already signed and
    // whether it still counts under the template's rule. Matched by email or phone, never by name.
    const onFile = h('div', { class: 'on-file', role: 'status', 'aria-live': 'polite' });
    let lookupSeq = 0;
    async function lookUp() {
      const email = inputs.email.value.trim();
      const phone = inputs.phone.value.trim();
      const seq = ++lookupSeq;
      if (!doc.value || (!email && phone.replace(/[^0-9]/g, '').length < 7)) { onFile.replaceChildren(); return; }
      const q = new URLSearchParams({ template: doc.value });
      if (email) q.set('email', email);
      if (phone) q.set('phone', phone);
      let r;
      try { r = await api('GET', `/waivers/check?${q}`); } catch { if (seq === lookupSeq) onFile.replaceChildren(); return; }
      if (seq === lookupSeq) onFile.replaceChildren(...onFileView(r));
    }
    for (const el of [inputs.email, inputs.phone]) el.addEventListener('change', lookUp);
    doc.addEventListener('change', lookUp);

    // Kiosk tablets that can take the document. Without one, "this tablet" means this device.
    let kiosks = [];
    try { kiosks = (await api('GET', '/kiosks')).kiosks.filter((k) => k.active); } catch { kiosks = []; }
    const tablet = h('select', { name: 'tablet', 'aria-label': 'Which tablet' },
      kiosks.map((k) => h('option', { value: String(k.id), text: `Kiosk: ${k.name}` })),
      h('option', { value: '', text: 'This device' }));
    const how = h('fieldset', null, h('legend', { text: 'How will they sign' }),
      h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'how', value: 'tablet', checked: true }), ' Hand them this tablet'),
      kiosks.length ? h('div', { class: 'choice-more' }, tablet) : null,
      h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'how', value: 'qr' }), ' Show a QR code for their phone'),
      h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'how', value: 'link' }), ' Send them a link before they arrive'));

    const condEd = conditionEditor(null);
    const condBox = h('details', { class: 'condition-new' }, h('summary', { text: 'Device condition (optional). Photos can be added on the next screen.' }), condEd.node);
    const signersEd = signersEditor(againSigners);
    const signersBox = h('details', { class: 'signers-new', open: againSigners.length > 0 }, h('summary', { text: 'Other people signing (optional)' }), signersEd.node);

    const form = h('form', { class: 'stack', on: { submit: async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      const fields = {};
      for (const f of staffFields) if (f.shown && f.input.value !== '') fields[f.id] = f.kind === 'number' ? Number(f.input.value) : f.input.value;
      const way = form.how.value;
      const channel = way === 'tablet' ? 'kiosk' : way === 'qr' ? 'qr' : 'link';
      const body = {
        template: doc.value, channel, ticket_number: inputs.ticket.value || undefined, fields,
        kiosk: way === 'tablet' && kiosks.length && tablet.value ? Number(tablet.value) : undefined,
        customer: { name: inputs.name.value, phone: inputs.phone.value || undefined, email: inputs.email.value || undefined },
        device: { make: inputs.make.value || undefined, model: inputs.model.value || undefined, serial: inputs.serial.value || undefined },
        condition: condBox.open ? condEd.value() : undefined,
        other_signers: signersBox.open ? signersEd.value() : undefined,
      };
      try {
        const made = await api('POST', '/signings', body);
        if (made.kiosk) showSentToKiosk(made);
        else showReady(made, way);
      } catch (e) { showError(err, e); }
    } } },
    field('Document', doc), field('Customer name', inputs.name), field('Phone', inputs.phone), field('Email', inputs.email), onFile,
    field('Device make', inputs.make), field('Model', inputs.model), field('Serial or IMEI', inputs.serial),
    field('Ticket number', inputs.ticket), condBox, signersBox, staffBox, how, err, h('button', { type: 'submit', text: 'Start signing' }));
    screen('New signing', usable.length ? form : h('p', { text: 'There is no published template yet.' }));
    loadStaffFields();
    if (again) lookUp();
  }

  // ---------- signed documents that run out soon (phase 4, see docs/VALIDITY.md)

  async function showExpiring(query) {
    const pick = (name, value, choices) => h('select', { name }, choices.map(([v, l]) => h('option', { value: String(v), text: l, selected: String(value) === String(v) })));
    const days = pick('days', query.get('days') || '30', [[7, 'Next 7 days'], [14, 'Next 14 days'], [30, 'Next 30 days'], [60, 'Next 60 days'], [90, 'Next 90 days']]);
    const past = pick('ran_out_days', query.get('ran_out_days') || '0', [[0, 'Leave out'], [30, 'Last 30 days'], [90, 'Last 90 days']]);
    const tpl = h('select', { name: 'template' }, h('option', { value: '', text: 'All documents with a time limit' }));
    try {
      const t = await loadTemplates();
      for (const x of t.templates || []) if (!x.archived) tpl.append(h('option', { value: x.slug, text: x.name, selected: query.get('template') === x.slug }));
    } catch { /* the filter still works without names */ }
    const err = errorBox();
    const out = h('div', { class: 'stack' });
    const params = () => {
      const p = new URLSearchParams({ days: days.value });
      if (past.value !== '0') p.set('ran_out_days', past.value);
      if (tpl.value) p.set('template', tpl.value);
      return p;
    };
    const form = h('form', { class: 'filters', on: { submit: (ev) => {
      ev.preventDefault();
      const target = `#/expiring?${params()}`;
      if (location.hash === target) load(); else location.hash = target;
    } } },
    field('Runs out in', days), field('Also show those that ran out', past), field('Document', tpl),
    h('div', { class: 'field end' }, h('button', { type: 'submit', text: 'Show' })));

    async function load() {
      err.textContent = '';
      let r;
      try { r = await api('GET', `/waivers/expiring?${params()}`); } catch (e) { out.replaceChildren(); return showError(err, e); }
      if (!r.templates_with_time_limit) {
        return out.replaceChildren(h('p', { class: 'muted', text: 'None of your templates has a time limit yet. Set one in the template editor, under How long a signature counts, and signed copies that run out show up here.' }));
      }
      if (!r.items.length) return out.replaceChildren(h('p', { class: 'muted', text: 'No signed documents run out in this period.' }));
      const left = (x) => (x.state === 'ran_out' ? 'Ran out' : x.days_left === 0 ? 'Today' : x.days_left === 1 ? '1 day' : `${x.days_left} days`);
      const rows = r.items.map((x) => h('tr', null,
        h('td', null, h('a', { href: `#/signings/${x.signing_id}`, text: x.customer.name })),
        h('td', { text: [x.customer.phone, x.customer.email].filter(Boolean).join(', ') }),
        h('td', { text: x.template.name }),
        h('td', { text: dayText(x.signed_at) }),
        h('td', { text: dayText(x.valid_until) }),
        h('td', null, h('span', { class: `badge ${x.state === 'ran_out' ? 'warn' : ''}`, text: left(x) })),
        h('td', null, h('a', { class: 'button secondary', href: `#/new?again=${x.signing_id}`, text: 'Sign again', 'aria-label': `Start a new signing for ${x.customer.name}` }))));
      out.replaceChildren(
        h('p', { role: 'status', text: `${r.running_out} running out${r.ran_out_days ? `, ${r.ran_out} ran out` : ''}.${r.truncated ? ` Showing the first ${r.items.length}.` : ''}` }),
        h('div', { class: 'scroll' }, h('table', null,
          h('thead', null, h('tr', null, ['Customer', 'Contact', 'Document', 'Signed', 'Runs out', 'Left', ''].map((c) => h('th', { scope: 'col', text: c })))),
          h('tbody', null, rows))));
    }

    screen('Running out soon',
      h('p', { class: 'muted', text: 'Signed documents that reach the end of their time limit soon, under the rule set on each template. Customers who already signed the same document again are left out. Sign again opens New signing with their details filled in.' }),
      form, err, out);
    load();
  }

  // The QR code is drawn here in the browser by public/qr.js. Nothing is sent to an outside service.
  function qrImage(url) {
    const img = h('img', { class: 'qr', alt: 'QR code for the signing link', width: 280, height: 280 });
    img.src = 'data:image/svg+xml,' + encodeURIComponent(window.QR.toSvg(url));
    return img;
  }

  function showReady(made, how) {
    const url = made.link.url;
    const copied = h('p', { class: 'muted small', role: 'status' });
    const expires = when(made.link.expires_at);
    const linkBox = h('p', null, h('input', { class: 'wide', readonly: true, value: url, 'aria-label': 'Signing link', on: { focus: (e) => e.target.select() } }));
    const copy = h('button', { type: 'button', class: how === 'qr' ? 'secondary' : null, text: 'Copy link', on: { click: async () => {
      try { await navigator.clipboard.writeText(url); copied.textContent = 'Link copied.'; } catch { copied.textContent = 'Select the link above and copy it.'; }
    } } });
    const emailBox = h('div', { class: 'stack' });
    if (state.status && state.status.email_ready && made.signing.customer.email) {
      const eErr = errorBox();
      const eDone = h('p', { class: 'muted small', role: 'status' });
      emailBox.append(h('button', { type: 'button', class: 'secondary', text: `Send by email to ${made.signing.customer.email}`, on: { click: async () => {
        eErr.textContent = ''; eDone.textContent = '';
        try {
          const r = await api('POST', `/signings/${made.signing.id}/email`);
          if (r.email.sent) { eDone.textContent = 'Sent. The link above no longer works; the customer uses the one in the email.'; linkBox.hidden = true; } else eErr.textContent = r.email.error;
        } catch (e) { showError(eErr, e); }
      } } }), eErr, eDone);
    }
    const smsBox = h('div', { class: 'stack' });
    if (state.status && state.status.sms_ready && made.signing.customer.phone) {
      const tErr = errorBox();
      const tDone = h('p', { class: 'muted small', role: 'status' });
      smsBox.append(h('button', { type: 'button', class: 'secondary', text: `Send by text message to ${made.signing.customer.phone}`, on: { click: async () => {
        tErr.textContent = ''; tDone.textContent = '';
        try {
          const r = await api('POST', `/signings/${made.signing.id}/sms`);
          if (r.sms.sent) { tDone.textContent = `Sent to ${r.sms.to}. The link above no longer works; the customer uses the one in the text.`; linkBox.hidden = true; } else tErr.textContent = r.sms.error;
        } catch (e) { showError(tErr, e); }
      } } }), tErr, tDone);
    }
    const after = [
      emailBox, smsBox,
      state.status && state.status.email_ready ? null : h('p', { class: 'muted', text: 'To send links by email, add your email provider in Settings, Email.' }),
      h('p', { class: 'muted small', text: 'The link is shown only once. If it is lost, void this signing and start a new one.' }),
      h('p', null, h('a', { href: `#/signings/${made.signing.id}`, text: 'Open this signing to add device photos' }))];
    if (how === 'qr') {
      screen('Ready to sign',
        h('p', { text: `Ask the customer to scan the code with their phone camera, or send them the link. The link works once and expires on ${expires}.` }),
        h('div', { class: 'qr-box' }, qrImage(url)),
        linkBox,
        h('div', { class: 'row no-print' }, copy, h('button', { type: 'button', class: 'secondary', text: 'Print the code', on: { click: () => window.print() } })),
        copied, ...after);
      return;
    }
    screen('Ready to sign',
      h('p', { text: `Send the customer this link, or open it on this tablet. The link works once and expires on ${expires}.` }),
      linkBox,
      h('div', { class: 'row' }, copy,
        h('a', { class: 'button' + (how === 'tablet' ? '' : ' secondary'), href: url, text: 'Open on this tablet' })),
      copied, ...after);
  }

  function showSentToKiosk(made) {
    screen('Sent to the tablet',
      h('p', { text: `The document is on its way to the kiosk ${made.kiosk.name}. It opens there within a few seconds. Hand the customer the tablet.` }),
      h('p', { class: 'muted small', text: 'If the tablet was off or the customer walked away, open this signing and send it to a tablet again.' }),
      h('p', null, h('a', { href: `#/signings/${made.signing.id}`, text: 'Open this signing to add device photos' })),
      h('p', { class: 'muted small', text: 'Device photos can be added until the customer agrees to sign on screen.' }));
  }

  // ---------- settings (admins). There is no parts supplier tab: Parts4Cells is built in.

  const SETTINGS_TABS = [['shop', 'Shop'], ['staff', 'Staff'], ['sso', 'Single sign-on'], ['email', 'Email'], ['sms', 'Text messages'], ['pos', 'OpenRepairPOS'], ['webhooks', 'Webhooks'], ['keys', 'API keys and MCP'], ['deliveries', 'Deliveries'], ['data', 'Export and health']];

  function settingsScreen(tab, ...kids) {
    const nav = h('nav', { class: 'tabs row', 'aria-label': 'Settings' }, SETTINGS_TABS.map(([k, label]) => h('a', { href: `#/settings/${k}`, class: k === tab ? 'button' : 'button secondary', 'aria-current': k === tab ? 'page' : null, text: label })));
    screen('Settings', nav, ...kids);
  }
  function saved(box, text) { box.textContent = text || 'Saved.'; setTimeout(() => { box.textContent = ''; }, 4000); }
  function tickBox(label, checked) {
    const box = h('input', { type: 'checkbox' });
    box.checked = !!checked;
    return { box, node: h('label', { class: 'check' }, box, h('span', { text: label })) };
  }

  async function showSettings(tab) {
    let st;
    try { st = await api('GET', '/settings'); } catch (e) { return screen('Settings', h('p', { class: 'error', text: e.message })); }
    const err = errorBox();
    const ok = h('p', { class: 'muted small', role: 'status' });
    const put = async (body, after) => {
      err.textContent = '';
      try { await api('PUT', '/settings', body); state.status = await api('GET', '/status'); saved(ok); if (after) after(); } catch (e) { showError(err, e); }
    };

    if (tab === 'shop') {
      const name = h('input', { value: st.shop_name, maxlength: 100 });
      const hours = h('input', { type: 'number', min: 1, max: 720, value: String(st.link_hours) });
      const typed = tickBox('Allow a typed signature (for customers who cannot draw one)', st.allow_typed_signature);
      const warn = h('p', { class: 'muted small', text: 'With this off, customers who cannot draw have no way to sign on screen.' });
      warn.hidden = typed.box.checked;
      typed.box.addEventListener('change', () => { warn.hidden = typed.box.checked; });
      const days = h('input', { type: 'number', min: 0, max: 3650, value: String(st.client_details_days || 0) });
      const req2 = tickBox('Require two-step sign in for every staff member', st.require_two_factor);
      return settingsScreen(tab, h('form', { class: 'stack', on: { submit: (ev) => { ev.preventDefault(); put({ shop_name: name.value, link_hours: Number(hours.value), allow_typed_signature: typed.box.checked, client_details_days: Number(days.value), require_two_factor: req2.box.checked }); } } },
        field('Shop name', name, 'Shown to customers on the sign page and on PDF copies.'),
        field('Signing links work for (hours)', hours, '48 by default. A link always works only once.'),
        typed.node, warn,
        field('Blank IP addresses and browser details after (days)', days, '0 keeps them. The audit trail still checks after blanking.'),
        req2.node, h('p', { class: 'muted small' }, 'Staff without it can only open their account page until they turn it on. Turn it on for yourself first, on ', h('a', { href: '#/account', text: 'your account page' }), '. API keys are not affected.'),
        err, h('button', { type: 'submit', text: 'Save' }), ok));
    }

    if (tab === 'staff') {
      const users = await api('GET', '/users');
      const list = h('table', { class: 'list' }, h('thead', null, h('tr', null, ['Name', 'Email', 'Role', 'Active', 'Two-step sign in', 'Single sign-on', ''].map((t) => h('th', { text: t })))),
        h('tbody', null, users.map((u) => {
          const role = h('select', { 'aria-label': `Role for ${u.name}` }, ['tech', 'manager', 'admin'].map((r) => h('option', { value: r, text: r, selected: r === u.role ? true : null })));
          const active = h('input', { type: 'checkbox', 'aria-label': `${u.name} can sign in` });
          active.checked = u.active;
          const reset = u.two_factor && u.id !== state.me.id ? h('button', { type: 'button', class: 'link', text: 'Reset', 'aria-label': `Reset two-step sign in for ${u.name}`, on: { click: async () => {
            err.textContent = '';
            if (!window.confirm(`Reset two-step sign in for ${u.name}? Do this only if they lost their phone. They are signed out everywhere and set it up again.`)) return;
            try { await api('POST', `/users/${u.id}/two-factor/reset`); showSettings('staff'); } catch (e) { showError(err, e); }
          } } }) : null;
          const unlink = u.sso ? h('button', { type: 'button', class: 'link', text: 'Unlink', 'aria-label': `Unlink single sign-on for ${u.name}`, on: { click: async () => {
            err.textContent = '';
            if (!window.confirm(`Unlink single sign-on for ${u.name}? Their next single sign-on links again by their verified email.`)) return;
            try { await api('POST', `/users/${u.id}/sso/unlink`); showSettings('staff'); } catch (e) { showError(err, e); }
          } } }) : null;
          return h('tr', null, h('td', { text: u.name }), h('td', { text: u.email }), h('td', null, role), h('td', null, active), h('td', null, u.two_factor ? 'On ' : 'Off', reset), h('td', null, u.sso ? 'Linked ' : 'Not linked', unlink),
            h('td', null, h('button', { type: 'button', class: 'secondary', text: 'Save', on: { click: async () => {
              err.textContent = '';
              try { await api('PUT', `/users/${u.id}`, { role: role.value, active: active.checked }); saved(ok); } catch (e) { showError(err, e); }
            } } })));
        })));
      const n = h('input', { maxlength: 100 }); const e = h('input', { type: 'email' }); const pw = h('input', { type: 'password', autocomplete: 'new-password' });
      const r = h('select', null, ['tech', 'manager', 'admin'].map((x) => h('option', { value: x, text: x })));
      return settingsScreen(tab, list, err, ok,
        h('h2', { text: 'Add a staff member' }),
        h('p', { class: 'muted small', text: 'Tech: start signings and add notes. Manager: also templates, kiosk tablets, void and the CSV export. Admin: everything, including settings.' }),
        h('form', { class: 'stack', on: { submit: async (ev) => {
          ev.preventDefault(); err.textContent = '';
          try { await api('POST', '/users', { name: n.value, email: e.value, password: pw.value || undefined, role: r.value }); showSettings('staff'); } catch (x) { showError(err, x); }
        } } }, field('Name', n), field('Email', e), field('Password (8 characters or more)', pw, st.sso.ready ? 'Leave it empty for someone who will only use single sign-on.' : null), field('Role', r), h('button', { type: 'submit', text: 'Add' })));
    }

    if (tab === 'sso') {
      const c = st.sso;
      const on = tickBox('Turn on single sign-on', c.enabled);
      const issuer = h('input', { value: c.issuer, placeholder: 'https://accounts.google.com', spellcheck: 'false' });
      const client = h('input', { value: c.client_id, spellcheck: 'false', autocomplete: 'off' });
      const secret = h('input', { type: 'password', autocomplete: 'off', placeholder: c.client_secret_set ? 'Saved. Paste a new secret to replace it.' : '' });
      const label = h('input', { value: c.label, maxlength: 60, placeholder: 'your work account' });
      const trust = tickBox('Trust the email from the provider even when it does not mark it as verified', c.trust_unverified_email);
      const only = tickBox('Single sign-on is the only way in for staff (admins keep their password)', c.require_sso);
      const callback = `${location.origin}${c.callback_path}`;
      const found = h('div', { role: 'status' });
      const runCheck = async () => {
        found.replaceChildren(h('p', { class: 'muted small', text: 'Checking...' }));
        try {
          const r = await api('GET', '/sso/check');
          found.replaceChildren(h('p', { text: r.ok ? 'The provider answered and its settings fit.' : 'The provider answered, with these points to look at:' }),
            r.problems.length ? h('ul', null, r.problems.map((t) => h('li', { text: t }))) : null,
            h('p', { class: 'muted small', text: `Issuer ${r.issuer}. Signing keys this app can use: ${r.signing_keys}.` }));
        } catch (e) { found.replaceChildren(h('p', { class: 'error', text: e.message })); }
      };
      return settingsScreen(tab,
        h('p', { text: c.ready ? 'Single sign-on is on. Staff see a sign in button for your provider on the sign in page.' : 'Staff can sign in with the account they already use for work, through your own identity provider: Google Workspace, Microsoft Entra ID, Okta, Auth0, Keycloak or any provider that supports OpenID Connect.' }),
        h('ol', { class: 'small' },
          h('li', { text: 'In your provider, register a new web application (OpenID Connect).' }),
          h('li', null, 'Give it this redirect address: ', h('code', { text: callback })),
          h('li', { text: 'Copy the issuer address, the client id and the client secret here, then press Check.' }),
          h('li', { text: 'Add every staff member in Settings, Staff, with the same email they use at the provider. The first single sign-on links their provider account.' })),
        h('form', { class: 'stack', on: { submit: (ev) => {
          ev.preventDefault();
          const body = { sso: { issuer: issuer.value, client_id: client.value, label: label.value, trust_unverified_email: trust.box.checked, enabled: on.box.checked, require_sso: on.box.checked && only.box.checked } };
          if (secret.value) body.sso.client_secret = secret.value;
          put(body, () => showSettings('sso'));
        } } },
        field('Issuer address', issuer, 'From your provider. Google: https://accounts.google.com. Microsoft: https://login.microsoftonline.com/your-tenant-id/v2.0.'),
        field('Client id', client), field('Client secret', secret, 'Kept in your own database and never shown again.'),
        field('Button name', label, 'The button says Sign in with this name.'),
        on.node, only.node, h('p', { class: 'muted small', text: 'Admins can always sign in with their password, so a provider outage cannot lock your shop out.' }),
        trust.node, h('p', { class: 'muted small', text: 'Leave this off unless your provider never marks emails as verified (some Microsoft setups). Turn it on only for a provider that you control.' }),
        err, h('button', { type: 'submit', text: 'Save' }), ok),
        h('p', null, h('button', { type: 'button', class: 'secondary', text: 'Check the provider', on: { click: runCheck } })), found,
        c.client_secret_set ? h('p', null, h('button', { type: 'button', class: 'link', text: 'Remove the saved client secret', on: { click: () => put({ sso: { client_secret: '' } }, () => showSettings('sso')) } })) : null);
    }

    if (tab === 'email') {
      const from = h('input', { value: st.email.from, placeholder: 'Your Shop <repairs@yourshop.com>' });
      const reply = h('input', { type: 'email', value: st.email.reply_to });
      const key = h('input', { type: 'password', autocomplete: 'off', placeholder: st.email.key_set ? 'Saved. Paste a new key to replace it.' : 're_...' });
      const copy = tickBox('Email the customer a signed copy (PDF) after they sign', st.email.send_copy);
      return settingsScreen(tab,
        h('p', { text: st.email.ready ? 'Email is set up. Staff can send signing links by email, and customers get their signed copy.' : 'Email is not set up yet. Until it is, staff copy links or show a QR code, and customers download their copy on the done screen.' }),
        h('p', { class: 'muted small', text: 'Email goes out through your own Resend account (resend.com, free plan available) from an address on a domain you verified there. The key is kept in your own database and never shown again.' }),
        st.email.key_from_environment ? h('p', { class: 'muted small', text: 'The key comes from the RESEND_API_KEY variable in your deployment, which wins over a key saved here.' }) : null,
        h('form', { class: 'stack', on: { submit: (ev) => {
          ev.preventDefault();
          const body = { email: { from: from.value, reply_to: reply.value, send_copy: copy.box.checked } };
          if (key.value) body.email.api_key = key.value;
          put(body, () => showSettings('email'));
        } } }, field('Send from', from), field('Reply to (optional)', reply), field('Resend API key', key), copy.node, err, h('button', { type: 'submit', text: 'Save' }), ok),
        st.email.key_set ? h('p', null, h('button', { type: 'button', class: 'link', text: 'Remove the saved key', on: { click: () => put({ email: { api_key: '' } }, () => showSettings('email')) } })) : null);
    }

    if (tab === 'sms') {
      const m = st.sms;
      const provider = h('select', null, [['', 'Off'], ['twilio', 'Twilio'], ['webhook', 'My own SMS gateway (webhook)']].map(([k, v]) => h('option', { value: k, text: v, selected: m.provider === k })));
      const sid = h('input', { value: m.twilio_account_sid, placeholder: 'AC...', autocomplete: 'off', spellcheck: false });
      const token = h('input', { type: 'password', autocomplete: 'off', placeholder: m.auth_token_set ? 'Saved. Paste a new token to replace it.' : 'Auth token' });
      const from = h('input', { value: m.from, placeholder: '+447700900123, MG... or a sender name' });
      const hook = h('input', { value: m.webhook_url, placeholder: 'https://gateway.yourshop.com/sms' });
      const hookToken = h('input', { type: 'password', autocomplete: 'off', placeholder: m.webhook_token_set ? 'Saved. Paste a new token to replace it.' : 'Optional' });
      const cc = h('input', { value: m.country_code, placeholder: '+44', maxlength: 5, inputmode: 'tel' });
      const twilioPart = h('div', { class: 'stack' }, field('Twilio Account SID', sid), field('Twilio auth token', token), field('Send from', from, 'A phone number from your Twilio account with its country code, a Messaging Service SID, or a sender name where your country allows one.'));
      const hookPart = h('div', { class: 'stack' }, field('SMS gateway address', hook, 'Each text is a POST with JSON: type "sms", to (the number with its country code) and body. Any 2xx answer counts as sent.'), field('Gateway token (optional)', hookToken, 'Sent as Authorization: Bearer with every text.'));
      const show = () => { twilioPart.hidden = provider.value !== 'twilio'; hookPart.hidden = provider.value !== 'webhook'; };
      provider.addEventListener('change', show); show();
      const testTo = h('input', { type: 'tel', autocomplete: 'off', placeholder: '+447700900123' });
      const testErr = errorBox();
      const testDone = h('p', { class: 'muted small', role: 'status' });
      return settingsScreen(tab,
        h('p', { text: m.ready ? 'Text messages are set up. Staff can send signing links by text message.' : 'Text messages are not set up yet. Until they are, staff copy links, show a QR code or send them by email.' }),
        h('p', { class: 'muted small', text: 'Texts go out through your own Twilio account or your own SMS gateway, and your provider bills you for them. The token is kept in your own database and never shown again. Each staff member can send 30 texts an hour; change sms_user in the API settings.' }),
        m.from_environment ? h('p', { class: 'muted small', text: 'Twilio values come from the TWILIO_SID, TWILIO_TOKEN and TWILIO_FROM variables in your deployment, which win over values saved here.' }) : null,
        h('form', { class: 'stack', on: { submit: (ev) => {
          ev.preventDefault();
          const body = { sms: { provider: provider.value, twilio_account_sid: sid.value, from: from.value, webhook_url: hook.value, country_code: cc.value } };
          if (token.value) body.sms.twilio_auth_token = token.value;
          if (hookToken.value) body.sms.webhook_token = hookToken.value;
          put(body, () => showSettings('sms'));
        } } }, field('Send texts with', provider), twilioPart, hookPart,
        field('Default country code', cc, 'Used when a customer phone is typed without one, such as 07700 900123. One leading 0 is dropped.'),
        err, h('button', { type: 'submit', text: 'Save' }), ok),
        m.ready ? h('form', { class: 'stack', on: { submit: async (ev) => {
          ev.preventDefault(); testErr.textContent = ''; testDone.textContent = '';
          try { const r = await api('POST', '/settings/sms/test', { to: testTo.value }); if (r.sms.sent) testDone.textContent = `Sent to ${r.sms.to}.`; else testErr.textContent = r.sms.error; } catch (e) { showError(testErr, e); }
        } } }, h('h2', { text: 'Send a test text' }), field('Phone number', testTo), testErr, testDone, h('button', { type: 'submit', class: 'secondary', text: 'Send test' })) : null,
        m.auth_token_set || m.webhook_token_set ? h('p', null, h('button', { type: 'button', class: 'link', text: 'Remove the saved tokens', on: { click: () => put({ sms: { twilio_auth_token: '', webhook_token: '' } }, () => showSettings('sms')) } })) : null);
    }

    if (tab === 'pos') {
      const url = h('input', { value: st.openrepairpos.url, placeholder: 'https://pos.yourshop.com' });
      const key = h('input', { type: 'password', autocomplete: 'off', placeholder: st.openrepairpos.key_set ? 'Saved. Paste a new key to replace it.' : 'orp_...' });
      return settingsScreen(tab,
        h('p', { text: 'When a signing with a ticket number is signed, a note with the verify link and the record hash is added to that ticket in your OpenRepairPOS. Waivers also works fully on its own.' }),
        h('p', { class: 'muted small', text: 'Create an API key in OpenRepairPOS, Settings, API keys, and paste it here with your OpenRepairPOS address. The ticket number on the signing must match the ticket number in OpenRepairPOS.' }),
        h('form', { class: 'stack', on: { submit: (ev) => {
          ev.preventDefault();
          const body = { openrepairpos: { url: url.value } };
          if (key.value) body.openrepairpos.api_key = key.value;
          put(body, () => showSettings('pos'));
        } } }, field('OpenRepairPOS address', url), field('OpenRepairPOS API key', key), err, h('button', { type: 'submit', text: 'Save' }), ok),
        st.openrepairpos.url || st.openrepairpos.key_set ? h('p', null, h('button', { type: 'button', class: 'link', text: 'Unlink OpenRepairPOS', on: { click: () => put({ openrepairpos: { url: '', api_key: '' } }, () => showSettings('pos')) } })) : null);
    }

    if (tab === 'webhooks') {
      const d = await api('GET', '/webhooks');
      const shown = h('div');
      const rows = d.webhooks.map((w) => h('li', { class: 'card' },
        h('p', null, h('code', { text: w.url })),
        h('p', { class: 'muted small', text: `${w.active ? 'Active' : 'Paused' + (w.paused_reason ? ': ' + w.paused_reason : '')}. Events: ${w.events.join(', ')}. Failed deliveries: ${w.failed}.` }),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'secondary', text: 'Send a test', on: { click: async () => { try { await api('POST', `/webhooks/${w.id}/test`); saved(ok, 'Test queued. See Deliveries.'); } catch (e) { showError(err, e); } } } }),
          h('button', { type: 'button', class: 'secondary', text: w.active ? 'Pause' : 'Resume', on: { click: async () => { try { await api('PUT', `/webhooks/${w.id}`, { active: !w.active }); showSettings('webhooks'); } catch (e) { showError(err, e); } } } }),
          h('button', { type: 'button', class: 'danger', text: 'Remove', on: { click: async () => { try { await api('DELETE', `/webhooks/${w.id}`); showSettings('webhooks'); } catch (e) { showError(err, e); } } } }))));
      const url = h('input', { placeholder: 'https://example.com/hooks/waivers' });
      const boxes = d.events.map((ev) => { const c = tickBox(ev, true); c.box.value = ev; return c; });
      return settingsScreen(tab,
        h('p', { class: 'muted small', text: 'Each delivery is a POST with JSON, signed with the header X-OpenRepair-Waivers-Signature (sha256= and the HMAC SHA-256 of id.timestamp.body with the secret). Up to 8 tries over about 45 hours. Payloads hold ids, status and ticket number, not customer contact details.' }),
        h('ul', { class: 'plain stack' }, rows), shown, err, ok,
        h('h2', { text: 'Add a webhook' }),
        h('form', { class: 'stack', on: { submit: async (ev) => {
          ev.preventDefault(); err.textContent = '';
          try {
            const r = await api('POST', '/webhooks', { url: url.value, events: boxes.filter((b) => b.box.checked).map((b) => b.box.value) });
            await showSettings('webhooks');
            const box = document.createElement('p');
            box.className = 'card';
            box.append(h('strong', { text: 'Signing secret, shown once: ' }), h('code', { text: r.secret }));
            view.querySelector('section').prepend(box);
          } catch (e) { showError(err, e); }
        } } }, field('Address (https)', url), h('fieldset', null, h('legend', { text: 'Events' }), boxes.map((b) => b.node)), h('button', { type: 'submit', text: 'Add webhook' })));
    }

    if (tab === 'keys') {
      const keys = await api('GET', '/api-keys');
      const shown = h('div');
      const name = h('input', { maxlength: 100, placeholder: 'Claude, ChatGPT, front desk script' });
      const ro = tickBox('Read only (can look things up but not change anything)', false);
      return settingsScreen(tab,
        h('p', { text: 'An API key lets a script or a chat assistant use this app. A key acts as a manager, or with read only as a tech that cannot change anything.' }),
        h('p', { class: 'muted small' }, 'MCP for ChatGPT, Claude and other assistants: add ', h('code', { text: `${location.origin}/mcp` }), ' as a custom connector and send the key as a Bearer token. REST API: send Authorization: Bearer with the key to any /api route.'),
        h('ul', { class: 'plain' }, keys.map((k) => h('li', null, `${k.name} (${k.prefix}..., ${k.read_only ? 'read only' : 'full'})${k.revoked_at ? ', revoked' : ''}${k.last_used_at ? ', last used ' + when(k.last_used_at) : ''} `,
          k.revoked_at ? null : h('button', { type: 'button', class: 'link', text: 'Revoke', on: { click: async () => { try { await api('DELETE', `/api-keys/${k.id}`); showSettings('keys'); } catch (e) { showError(err, e); } } } })))),
        shown, err,
        h('form', { class: 'stack', on: { submit: async (ev) => {
          ev.preventDefault(); err.textContent = '';
          try {
            const r = await api('POST', '/api-keys', { name: name.value, read_only: ro.box.checked });
            await showSettings('keys');
            const box = document.createElement('p');
            box.className = 'card';
            box.append(h('strong', { text: 'New key, shown once. Copy it now: ' }), h('code', { text: r.key }));
            view.querySelector('section').prepend(box);
          } catch (e) { showError(err, e); }
        } } }, field('Key name', name), ro.node, h('button', { type: 'submit', text: 'Create key' })));
    }

    if (tab === 'deliveries') {
      const d = await api('GET', '/deliveries?limit=100');
      return settingsScreen(tab,
        h('p', { text: d.failed ? `${d.failed} failed. Use Retry now once the receiving side is fixed.` : 'Nothing has failed.' }),
        d.deliveries.length ? h('table', { class: 'list' }, h('thead', null, h('tr', null, ['When', 'What', 'Status', 'Tries', 'Last answer', ''].map((t) => h('th', { text: t })))),
          h('tbody', null, d.deliveries.map((x) => h('tr', null,
            h('td', { text: when(x.created_at) }), h('td', { text: `${DELIVERY_TEXT[x.kind] || x.kind}${x.kind === 'webhook' ? ' ' + x.event : ''}` }),
            h('td', { text: STATE_TEXT[x.state] || x.state }), h('td', { text: String(x.tries) }),
            h('td', { text: x.last_error || (x.last_code ? String(x.last_code) : '') }),
            h('td', null, ['failed', 'cancelled'].includes(x.state) ? h('button', { type: 'button', class: 'secondary', text: 'Retry now', on: { click: async () => { try { await api('POST', `/deliveries/${x.id}/retry`); showSettings('deliveries'); } catch (e) { showError(err, e); } } } }) : null))))) : h('p', { class: 'muted', text: 'No deliveries yet. They appear here once email, OpenRepairPOS or a webhook is set up.' }),
        err);
    }

    // Export and health
    let chain = null; let held = [];
    try { chain = await api('GET', '/events/verify'); } catch { chain = null; }
    try { held = (await api('GET', '/offline-held')).held; } catch { held = []; }
    return settingsScreen('data',
      h('h2', { text: 'Export' }),
      h('p', { text: 'Your data is yours. Download it any time.' }),
      h('p', { class: 'buttons' },
        h('a', { class: 'button', href: '/api/export/signings.csv', download: true, text: 'Signings as CSV' }),
        h('a', { class: 'button secondary', href: '/api/export/full.json', download: true, text: 'Everything as JSON' })),
      h('p', { class: 'muted small', text: 'The JSON export holds every table except secrets (passwords, keys and link tokens). Check one without the app: npm run check-export -- the-file.json' }),
      await bulkExport(),
      h('h2', { text: 'Health' }),
      chain ? h('p', { text: chain.ok ? `Audit trail intact: ${chain.length} events, each chained to the one before.` : `Audit trail problem at event ${chain.first_bad}: ${chain.problem}.` }) : null,
      held.length ? h('div', null, h('h2', { text: 'Kiosk syncs kept for review' }), h('ul', { class: 'plain' }, held.map((x) => h('li', { text: `${when(x.received_at)}, signing ${x.signing_id || '?'}: ${x.reason}` })))) : null);
  }

  // Bulk exports (phase 4): signed copies of a date range as one ZIP archive, and one document as
  // a CSV with a column per field. Both are plain downloads, so the browser saves the file.
  async function bulkExport() {
    const docs = [];
    try { for (const x of (await loadTemplates()).templates || []) docs.push(x); } catch { /* the lists stay empty */ }
    const from = h('input', { type: 'date', name: 'from' });
    const to = h('input', { type: 'date', name: 'to' });
    const zipDoc = h('select', { name: 'template' }, h('option', { value: '', text: 'All documents' }), docs.map((x) => h('option', { value: x.slug, text: x.name })));
    const withAudit = tickBox('Add the audit report of each record', false);
    const zipLink = h('a', { class: 'button', download: true, text: 'Download signed copies' });
    const csvDoc = h('select', { name: 'csv_template' }, docs.map((x) => h('option', { value: x.slug, text: x.name })));
    const csvLink = h('a', { class: 'button secondary', download: true, text: 'Download this document as CSV' });
    const update = () => {
      const q = new URLSearchParams();
      if (from.value) q.set('from', from.value);
      if (to.value) q.set('to', to.value);
      if (zipDoc.value) q.set('template', zipDoc.value);
      if (withAudit.box.checked) q.set('audit', '1');
      zipLink.href = `/api/export/copies.zip${q.toString() ? '?' + q : ''}`;
      csvLink.href = csvDoc.value ? `/api/export/template.csv?template=${encodeURIComponent(csvDoc.value)}` : '#';
    };
    for (const el of [from, to, zipDoc, withAudit.box, csvDoc]) el.addEventListener('change', update);
    update();
    return h('div', null,
      h('h2', { text: 'Signed copies in one archive' }),
      h('p', { text: 'A ZIP file with the signed copy PDF of every record signed between the two dates, an index with the hash of each file, and if you like the audit reports. Up to 200 records per archive: for more, pick a shorter range or one document.' }),
      h('div', { class: 'row' }, field('Signed from', from), field('Signed to', to), field('Document', zipDoc)),
      withAudit.node,
      h('p', { class: 'buttons' }, zipLink),
      h('h2', { text: 'One document as CSV' }),
      h('p', { text: 'One row per signing of the document, with a column for every field and every point the customer marks, over all its versions. Signed rows hold exactly what was signed.' }),
      docs.length ? h('div', null, field('Document', csvDoc), h('p', { class: 'buttons' }, csvLink)) : h('p', { class: 'muted', text: 'No documents yet.' }));
  }

  // ---------- kiosk tablets

  async function showKiosk() {
    const err = errorBox();
    let list = [];
    try { list = (await api('GET', '/kiosks')).kiosks; } catch (e) { showError(err, e); }
    const rows = list.map((k) => h('tr', null,
      h('td', { text: k.name }),
      h('td', { text: k.active ? 'Active' : `Revoked ${when(k.revoked_at)}` }),
      h('td', { text: k.last_seen_at ? when(k.last_seen_at) : 'Not yet' }),
      h('td', null, k.active && can('manager') ? h('button', { type: 'button', class: 'danger small-btn', text: 'Revoke', on: { click: async () => {
        if (!window.confirm(`Revoke the kiosk ${k.name}? That tablet stops working as a kiosk at once.`)) return;
        try { await api('DELETE', `/kiosks/${k.id}`); showKiosk(); } catch (e) { showError(err, e); }
      } } }) : null)));
    const table = list.length ? h('div', { class: 'scroll' }, h('table', null,
      h('thead', null, h('tr', null, ['Tablet', 'Status', 'Last seen', 'Actions'].map((c) => h('th', { scope: 'col', text: c })))),
      h('tbody', null, rows))) : h('p', { class: 'muted', text: 'No kiosk tablets yet.' });

    const name = h('input', { name: 'name', maxlength: 60, value: 'Front counter', required: true });
    const start = can('manager') ? h('form', { class: 'stack', on: { submit: async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      try {
        const made = await api('POST', '/kiosks', { name: name.value, this_device: true });
        try { localStorage.setItem('orw-kiosk', made.token); } catch {
          throw new Error('This browser does not let the app keep the kiosk key. Turn off private browsing and try again.');
        }
        location.replace('/kiosk');
      } catch (e) { showError(err, e); }
    } } },
    field('Tablet name', name),
    h('p', { class: 'muted small', text: 'Starting kiosk mode signs you out on this tablet. To leave kiosk mode later, tap the top right corner of the welcome screen three times and sign in.' }),
    h('p', { class: 'muted small', text: 'Tip: turn on screen pinning (Android) or Guided Access (iPad) so customers stay on the signing screens.' }),
    h('button', { type: 'submit', text: 'Start kiosk on this tablet' })) : h('p', { class: 'muted', text: 'A manager or admin can start kiosk mode on a tablet.' });

    screen('Kiosk',
      h('p', { text: 'Use this on a shop tablet. The tablet shows only the signing screens. Staff send a document to it from New signing, and it opens there for the customer. Signing without internet on the tablet is something we\'re working on.' }),
      start, err,
      h('h2', { text: 'Kiosk tablets' }), table);
  }

    // ---------- signings archive

  async function showSignings(query) {
    const q = h('input', { type: 'search', name: 'q', value: query.get('q') || '', placeholder: 'Search by name, phone, email, serial or ticket number', maxlength: 200 });
    const status = h('select', { name: 'status' }, [['all', 'All'], ['waiting', 'Waiting'], ['signed', 'Signed'], ['expired', 'Expired'], ['void', 'Void']]
      .map(([v, l]) => h('option', { value: v, text: l, selected: (query.get('status') || 'all') === v })));
    const tpl = h('select', { name: 'template' }, h('option', { value: '', text: 'All documents' }));
    const from = h('input', { type: 'date', name: 'from', value: query.get('from') || '' });
    const to = h('input', { type: 'date', name: 'to', value: query.get('to') || '' });
    const err = errorBox();
    const tbody = h('tbody');
    const more = h('button', { type: 'button', class: 'secondary', hidden: true, text: 'Show more' });
    const empty = h('p', { class: 'muted', hidden: true, text: 'No signings match. Try a shorter search or clear the filters.' });
    let next = null;

    try {
      const t = await loadTemplates();
      for (const x of t.templates || []) tpl.append(h('option', { value: x.slug, text: x.name, selected: query.get('template') === x.slug }));
    } catch { /* the filter still works without names */ }

    const params = () => {
      const p = new URLSearchParams();
      if (q.value.trim()) p.set('q', q.value.trim());
      if (status.value !== 'all') p.set('status', status.value);
      if (tpl.value) p.set('template', tpl.value);
      if (from.value) p.set('from', from.value);
      if (to.value) p.set('to', to.value);
      return p;
    };

    async function load(append) {
      err.textContent = '';
      const p = params();
      p.set('limit', '50');
      if (append && next) p.set('before', String(next));
      try {
        const r = await api('GET', `/signings?${p}`);
        if (!append) tbody.replaceChildren();
        for (const s of r.signings) {
          tbody.append(h('tr', null,
            h('td', { text: dayText(s.created_at) }),
            h('td', null, h('a', { href: `#/signings/${s.id}`, text: s.customer.name })),
            h('td', { text: deviceText(s.device) }),
            h('td', { text: `${s.template_name}, v${s.template.version}` }),
            h('td', { text: s.ticket_number || '' }),
            h('td', null, badge(s.status))));
        }
        next = r.next_before;
        more.hidden = !next;
        empty.hidden = tbody.children.length > 0;
      } catch (e) { showError(err, e); }
    }
    more.addEventListener('click', () => load(true));

    const form = h('form', { class: 'filters', role: 'search', on: { submit: (ev) => {
      ev.preventDefault();
      const p = params().toString();
      const target = `#/signings${p ? '?' + p : ''}`;
      if (location.hash === target) load(false); else location.hash = target;
    } } },
    field('Search', q), field('Status', status), field('Document', tpl), field('From', from), field('To', to),
    h('div', { class: 'field end' }, h('button', { type: 'submit', text: 'Search' })));

    screen('Signings', form, err,
      h('div', { class: 'scroll' }, h('table', null,
        h('thead', null, h('tr', null, ['Date', 'Customer', 'Device', 'Document', 'Ticket', 'Status'].map((c) => h('th', { scope: 'col', text: c })))),
        tbody)),
      empty, more);
    load(false);
  }

  // ---------- one signing

  const EVENT_TEXT = {
    'signing.created': 'Signing started', 'signing.sent': 'Link made', 'document.opened': 'Link opened',
    'consent.shown': 'Asked to agree to sign on screen', 'consent.accepted': 'Agreed to sign on screen',
    'consent.declined': 'Declined to sign on screen', 'document.shown': 'Document shown', 'clause.marked': 'Point marked',
    'signature.captured': 'Signature given', 'record.sealed': 'Record sealed', 'copy.sent': 'Copy sent',
    'copy.downloaded': 'Copy downloaded', 'offline.synced': 'Synced from the kiosk', 'signing.voided': 'Voided',
    'signing.expired': 'Link expired', 'pos.attached': 'Added to the OpenRepairPOS ticket', 'note.added': 'Staff note added',
    'condition.recorded': 'Device condition written down', 'photo.added': 'Device photo added', 'photo.removed': 'Device photo removed',
    'template.validity_set': 'Validity rule changed',
  };
  const DELIVERY_TEXT = { email: 'Signed copy by email', pos: 'Note on the OpenRepairPOS ticket', webhook: 'Webhook' };
  const STATE_TEXT = { pending: 'Waiting to send', sent: 'Sent', failed: 'Failed', cancelled: 'Stopped' };

  async function showSigning(id) {
    let d;
    try { d = await api('GET', `/signings/${encodeURIComponent(id)}`); } catch (e) { return screen('Signing', h('p', { class: 'error', text: e.message })); }
    const s = d.signing;
    const lines = [];
    if (['draft', 'sent', 'opened'].includes(s.status)) lines.push(`Waiting since ${when(s.sent_at || s.created_at)}.`);
    if (s.status === 'completed') lines.push(`Signed on ${when(s.completed_at)}.`);
    const validity = s.validity ? h('p', { class: `on-file-main ${VALIDITY_CLASS[s.validity.state] || ''}` }, s.validity.message,
      s.validity.newer_signing_id ? ' ' : null,
      s.validity.newer_signing_id ? h('a', { href: `#/signings/${s.validity.newer_signing_id}`, text: 'Open the newer signed copy' }) : null,
      !s.validity.newer_signing_id && (s.validity.state === 'resign' || (s.validity.days_left !== null && s.validity.days_left < 14)) ? ' ' : null,
      !s.validity.newer_signing_id && (s.validity.state === 'resign' || (s.validity.days_left !== null && s.validity.days_left < 14)) ? h('a', { href: `#/new?again=${s.id}`, text: 'Start a new signing for this customer' }) : null) : null;
    if (s.status === 'expired') lines.push(`Expired on ${when(s.expires_at)}.`);
    if (s.status === 'voided') lines.push(`Voided on ${when(s.voided_at)} by ${s.voided_by || 'staff'}: ${s.void_reason}.`);

    const details = h('dl', { class: 'details' },
      h('dt', { text: 'Phone' }), h('dd', { text: s.customer.phone || '' }),
      h('dt', { text: 'Email' }), h('dd', { text: s.customer.email || '' }),
      h('dt', { text: 'Device' }), h('dd', { text: deviceText(s.device) }),
      h('dt', { text: 'Ticket' }), h('dd', { text: s.ticket_number || '' }),
      ...(s.other_signers || []).flatMap((x) => [h('dt', { text: `Signer ${x.n}` }), h('dd', { text: `${x.name} (${x.role_label})` })]),
      h('dt', { text: 'Started' }), h('dd', { text: when(s.created_at) }));

    const proof = d.record ? h('div', { class: 'proof' },
      h('h2', { text: 'Proof' }),
      h('p', null, 'Verify code ', h('code', { text: d.record.verify_code }), '.'),
      h('p', { class: 'hash' }, 'Record hash ', h('code', { text: d.record.hash }), '.'),
      h('p', { text: `Signed with: ${d.record.signature_method === 'typed' ? 'typed name with confirm step' : 'drawn signature'}.` }),
      h('p', { class: 'buttons' },
        h('a', { class: 'button', href: `/api/records/${encodeURIComponent(d.record.id)}/pdf`, download: `signed-copy-${d.record.verify_code}.pdf`, text: 'Download signed copy' }),
        h('a', { class: 'button secondary', href: `/api/records/${encodeURIComponent(d.record.id)}/audit.pdf`, download: `audit-report-${d.record.verify_code}.pdf`, text: 'Download audit report' }),
        h('a', { class: 'button secondary', href: `/verify/${encodeURIComponent(d.record.verify_code)}`, target: '_blank', rel: 'noopener noreferrer', text: 'Open the public verify page' })),
      d.record.offline ? h('p', { text: 'Signed on a kiosk tablet while it had no connection, and synced later. The record keeps the tablet times and the time the app received it.' }) : null,
      d.deliveries && d.deliveries.length ? h('ul', { class: 'plain' }, d.deliveries.map((x) => h('li', { text: `${DELIVERY_TEXT[x.kind] || x.kind}: ${STATE_TEXT[x.state] || x.state}${x.last_error && x.state !== 'sent' ? '. ' + x.last_error : ''}` }))) : null,
      h('p', { class: 'muted small', text: 'Each download is added to the audit trail.' })) : null;

    // Notes
    const noteErr = errorBox();
    const noteText = h('textarea', { rows: 3, maxlength: 2000 });
    const notes = h('ul', { class: 'plain notes' }, d.notes.map(noteItem));
    const noteForm = h('form', { class: 'stack', on: { submit: async (ev) => {
      ev.preventDefault();
      noteErr.textContent = '';
      try {
        await api('POST', `/signings/${s.id}/notes`, { text: noteText.value });
        showSigning(id);
      } catch (e) { showError(noteErr, e); }
    } } }, field('Staff note. Customers never see notes. Each note is added to the audit trail.', noteText), noteErr, h('button', { type: 'submit', text: 'Save note' }));

    const events = h('ol', { class: 'events' }, d.events.map((e) => h('li', null,
      h('span', { text: EVENT_TEXT[e.type] || e.type }), ' ',
      h('span', { class: 'muted small', text: `${when(e.at)}${e.by ? ', ' + e.by : ''}${e.type === 'clause.marked' && e.data && e.data.clause ? ', point ' + e.data.clause : ''}` }))));

    const voidBtn = can('manager') && s.status !== 'voided' ? h('button', { type: 'button', class: 'danger', text: 'Void', on: { click: () => openVoid(s.id, id) } }) : null;

    // A waiting signing can be sent to a kiosk tablet, for example when the customer comes back.
    let toKiosk = null;
    if (['draft', 'sent', 'opened'].includes(s.status)) {
      let kiosks = [];
      try { kiosks = (await api('GET', '/kiosks')).kiosks.filter((k) => k.active); } catch { kiosks = []; }
      if (kiosks.length) {
        const pick = h('select', { 'aria-label': 'Which tablet' }, kiosks.map((k) => h('option', { value: String(k.id), text: k.name })));
        const kErr = errorBox();
        const kDone = h('p', { class: 'muted small', role: 'status' });
        toKiosk = h('div', { class: 'stack' }, h('div', { class: 'row' }, pick,
          h('button', { type: 'button', class: 'secondary', text: 'Send to the tablet', on: { click: async () => {
            kErr.textContent = ''; kDone.textContent = '';
            try { const r = await api('POST', `/signings/${s.id}/kiosk`, { kiosk: Number(pick.value) }); kDone.textContent = `Sent to ${r.kiosk.name}. It opens there within a few seconds.`; } catch (e) { showError(kErr, e); }
          } } })), kErr, kDone);
      }
    }
    if (s.kiosk) lines.push(`Sent to the kiosk ${s.kiosk.name || ''}.`.replace(' .', '.'));
    let byEmail = null;
    if (['draft', 'sent', 'opened'].includes(s.status) && s.customer.email && state.status && state.status.email_ready) {
      const eErr = errorBox();
      const eDone = h('p', { class: 'muted small', role: 'status' });
      byEmail = h('div', { class: 'stack' }, h('div', { class: 'row' }, h('button', { type: 'button', class: 'secondary', text: `Send a new link to ${s.customer.email}`, on: { click: async () => {
        eErr.textContent = ''; eDone.textContent = '';
        try { const r = await api('POST', `/signings/${s.id}/email`); if (r.email.sent) eDone.textContent = 'Sent. Any older link for this signing has stopped working.'; else eErr.textContent = r.email.error; } catch (e) { showError(eErr, e); }
      } } })), eErr, eDone);
    }

    let bySms = null;
    if (['draft', 'sent', 'opened'].includes(s.status) && s.customer.phone && state.status && state.status.sms_ready) {
      const tErr = errorBox();
      const tDone = h('p', { class: 'muted small', role: 'status' });
      bySms = h('div', { class: 'stack' }, h('div', { class: 'row' }, h('button', { type: 'button', class: 'secondary', text: `Text a new link to ${s.customer.phone}`, on: { click: async () => {
        tErr.textContent = ''; tDone.textContent = '';
        try { const r = await api('POST', `/signings/${s.id}/sms`); if (r.sms.sent) tDone.textContent = `Sent to ${r.sms.to}. Any older link for this signing has stopped working.`; else tErr.textContent = r.sms.error; } catch (e) { showError(tErr, e); }
      } } })), tErr, tDone);
    }

    screen(`${s.customer.name}. ${s.template.name}, version ${s.template.version}.`,
      h('p', null, badge(s.status), ' ', lines.join(' ')), validity,
      details, proof, conditionPanel(s, id),
      toKiosk, byEmail, bySms,
      voidBtn ? h('div', { class: 'row' }, voidBtn) : null,
      h('h2', { text: 'Notes' }), noteForm, notes,
      h('h2', { text: 'What happened, in order' }), events,
      h('p', null, h('a', { href: '#/signings', text: 'Back to signings' })));
  }

  function noteItem(n) {
    return h('li', null, h('p', { class: 'note-text', text: n.text }), h('p', { class: 'muted small', text: `${n.by || ''}, ${when(n.at)}` }));
  }

  // The void dialog. A reason is required; the server refuses a void without one too.
  const dialog = document.getElementById('void-dialog');
  const voidForm = document.getElementById('void-form');
  const voidErr = document.getElementById('void-error');
  let voidTarget = null;
  function openVoid(signingId, routeId) {
    voidTarget = { signingId, routeId };
    voidForm.reason.value = '';
    voidErr.textContent = '';
    if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
    voidForm.reason.focus();
  }
  document.getElementById('void-cancel').addEventListener('click', () => dialog.close());
  voidForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    voidErr.textContent = '';
    const reason = voidForm.reason.value.trim();
    if (!reason) { voidErr.textContent = 'Please give a reason.'; return; }
    try {
      await api('POST', `/signings/${voidTarget.signingId}/void`, { reason });
      dialog.close();
      showSigning(voidTarget.routeId);
    } catch (e) { showError(voidErr, e); }
  });

  boot();
})();
