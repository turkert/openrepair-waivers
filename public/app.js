// OpenRepair Waivers staff app (MVP item 7): setup, sign in, dashboard, new signing, the signings
// archive with search and filters, the record view with notes and void, and the templates list.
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
    if (r.status === 401 && path !== '/login' && path !== '/me') { state.me = null; showLogin(); throw new ApiError('Please sign in again.', 401); }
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

  // ---------- start up and sign in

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
    if (!state.me) { showLogin(); return; }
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

  function showLogin() {
    signedOut();
    const err = errorBox();
    const email = h('input', { name: 'email', type: 'email', autocomplete: 'username', required: true });
    const pass = h('input', { name: 'password', type: 'password', autocomplete: 'current-password', required: true });
    const form = h('form', { class: 'stack', on: { submit: async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      try {
        state.me = await api('POST', '/login', { email: email.value, password: pass.value });
        signedIn();
      } catch (e) { showError(err, e); }
    } } }, field('Email', email), field('Password', pass), err, h('button', { type: 'submit', text: 'Sign in' }));
    screen('Sign in', form);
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
    if (name === 'dashboard') return showDashboard();
    if (name === 'new') return showNewSigning();
    if (name === 'signings' && parts[1]) return showSigning(parts[1]);
    if (name === 'signings') return showSignings(query);
    if (name === 'templates') return showTemplates();
    if (name === 'kiosk') return showLater('Kiosk', 'Use this on a shop tablet. The tablet shows only the signing screens and keeps working without internet. Kiosk mode is something we\'re working on.');
    if (name === 'settings' && can('admin')) return showLater('Settings', 'Shop details, staff, email, webhooks, API keys, the OpenRepairPOS link, export and health will live here. We\'re working on it. There is no parts supplier tab: Parts4Cells is built in.');
    return screen('Page not found', h('p', null, h('a', { href: '#/', text: 'Back to the dashboard' })));
  }
  window.addEventListener('hashchange', route);

  function showLater(title, text) { screen(title, h('p', { text })); }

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
        tile(d.expired_this_week, 'Links expired this week', '#/signings?status=expired')),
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

  async function showTemplates() {
    let t;
    try { t = await loadTemplates(); } catch (e) { return screen('Templates', h('p', { class: 'error', text: e.message })); }
    const rows = (t.templates || []).map((x) => h('tr', null,
      h('td', { text: x.name }), h('td', { text: x.active_version ? `Version ${x.active_version}` : 'Not published' }),
      h('td', { text: x.published_at ? dayText(x.published_at) : '' }), h('td', { text: x.archived ? 'Archived' : 'In use' })));
    screen('Templates',
      h('p', { class: 'notice', text: 'These templates are a starting point, not legal advice. We do not claim they are valid in any place. Have them checked by a qualified person where your shop operates.' }),
      h('div', { class: 'scroll' }, h('table', null, h('thead', null, h('tr', null, ['Name', 'Current version', 'Last published', 'Status'].map((c) => h('th', { scope: 'col', text: c })))), h('tbody', null, rows))),
      h('p', { class: 'muted', text: 'The template editor is something we\'re working on. Until then, templates can be changed through the REST API.' }));
  }

  // ---------- new signing

  async function showNewSigning() {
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
          staffFields.push({ id: b.id, kind: b.kind, input });
          staffBox.append(field(b.label + (b.required ? '' : ' (optional)'), input));
        }
      } catch (e) { showError(err, e); }
    }
    doc.addEventListener('change', loadStaffFields);

    const how = h('fieldset', null, h('legend', { text: 'How will they sign' }),
      h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'how', value: 'tablet', checked: true }), ' Hand them this tablet'),
      h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'how', value: 'qr', disabled: true }), ' Show a QR code for their phone (we\'re working on it)'),
      h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'how', value: 'link' }), ' Send them a link before they arrive'));

    const form = h('form', { class: 'stack', on: { submit: async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      const fields = {};
      for (const f of staffFields) if (f.input.value !== '') fields[f.id] = f.kind === 'number' ? Number(f.input.value) : f.input.value;
      const body = {
        template: doc.value, channel: 'link', ticket_number: inputs.ticket.value || undefined, fields,
        customer: { name: inputs.name.value, phone: inputs.phone.value || undefined, email: inputs.email.value || undefined },
        device: { make: inputs.make.value || undefined, model: inputs.model.value || undefined, serial: inputs.serial.value || undefined },
      };
      try {
        const made = await api('POST', '/signings', body);
        showReady(made, form.how.value);
      } catch (e) { showError(err, e); }
    } } },
    field('Document', doc), field('Customer name', inputs.name), field('Phone', inputs.phone), field('Email', inputs.email),
    field('Device make', inputs.make), field('Model', inputs.model), field('Serial or IMEI', inputs.serial),
    field('Ticket number', inputs.ticket), staffBox, how, err, h('button', { type: 'submit', text: 'Start signing' }));
    screen('New signing', usable.length ? form : h('p', { text: 'There is no published template yet.' }));
    loadStaffFields();
  }

  function showReady(made, how) {
    const url = made.link.url;
    const copied = h('p', { class: 'muted small', role: 'status' });
    screen('Ready to sign',
      h('p', { text: `Send the customer this link, or open it on this tablet. The link works once and expires on ${when(made.link.expires_at)}.` }),
      h('p', null, h('input', { class: 'wide', readonly: true, value: url, 'aria-label': 'Signing link', on: { focus: (e) => e.target.select() } })),
      h('div', { class: 'row' },
        h('button', { type: 'button', text: 'Copy link', on: { click: async () => {
          try { await navigator.clipboard.writeText(url); copied.textContent = 'Link copied.'; } catch { copied.textContent = 'Select the link above and copy it.'; }
        } } }),
        h('a', { class: 'button' + (how === 'tablet' ? '' : ' secondary'), href: url, text: 'Open on this tablet' })),
      copied,
      h('p', { class: 'muted', text: 'To send links by email, add your email provider in Settings, Email. We\'re working on it.' }),
      h('p', { class: 'muted small', text: 'The link is shown only once. If it is lost, void this signing and start a new one.' }),
      h('p', null, h('a', { href: `#/signings/${made.signing.id}`, text: 'Open this signing' })));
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
  };

  async function showSigning(id) {
    let d;
    try { d = await api('GET', `/signings/${encodeURIComponent(id)}`); } catch (e) { return screen('Signing', h('p', { class: 'error', text: e.message })); }
    const s = d.signing;
    const lines = [];
    if (['draft', 'sent', 'opened'].includes(s.status)) lines.push(`Waiting since ${when(s.sent_at || s.created_at)}.`);
    if (s.status === 'completed') lines.push(`Signed on ${when(s.completed_at)}.`);
    if (s.status === 'expired') lines.push(`Expired on ${when(s.expires_at)}.`);
    if (s.status === 'voided') lines.push(`Voided on ${when(s.voided_at)} by ${s.voided_by || 'staff'}: ${s.void_reason}.`);

    const details = h('dl', { class: 'details' },
      h('dt', { text: 'Phone' }), h('dd', { text: s.customer.phone || '' }),
      h('dt', { text: 'Email' }), h('dd', { text: s.customer.email || '' }),
      h('dt', { text: 'Device' }), h('dd', { text: deviceText(s.device) }),
      h('dt', { text: 'Ticket' }), h('dd', { text: s.ticket_number || '' }),
      h('dt', { text: 'Started' }), h('dd', { text: when(s.created_at) }));

    const proof = d.record ? h('div', { class: 'proof' },
      h('h2', { text: 'Proof' }),
      h('p', null, 'Verify code ', h('code', { text: d.record.verify_code }), '.'),
      h('p', { class: 'hash' }, 'Record hash ', h('code', { text: d.record.hash }), '.'),
      h('p', { text: `Signed with: ${d.record.signature_method === 'typed' ? 'typed name with confirm step' : 'drawn signature'}.` }),
      h('p', { class: 'muted small', text: 'Download signed copy, Download audit report and Email copy to customer: we\'re working on it.' })) : null;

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

    screen(`${s.customer.name}. ${s.template.name}, version ${s.template.version}.`,
      h('p', null, badge(s.status), ' ', lines.join(' ')),
      details, proof,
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
