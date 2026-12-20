// Customer sign page. Every text from the server is set with textContent, never as HTML, so
// nothing a customer, staff member or template types can run as code on this page.
'use strict';
(function () {
  const token = decodeURIComponent(location.pathname.split('/')[2] || '');
  const main = document.getElementById('main');
  const footer = document.getElementById('footer');
  const KEY = 'orw-visit:' + token;
  let state = null;
  let visit = null;
  try { visit = sessionStorage.getItem(KEY); } catch (e) { visit = null; }

  // On a kiosk tablet (MVP item 9) the page goes back to the kiosk welcome screen when it is done,
  // and also when nobody touches it for a while, so the next customer never sees this one.
  // IDLE_RETURN_MS matches IDLE_RETURN_MS in src/kiosks.js.
  const IDLE_RETURN_MS = 5 * 60e3;
  let onKiosk = false;
  try { onKiosk = !!localStorage.getItem('orw-kiosk'); } catch (e) { onKiosk = false; }
  let idleTimer = null;
  function backToKiosk(after) {
    if (!onKiosk) return false;
    clearTimeout(idleTimer);
    setTimeout(() => { try { sessionStorage.removeItem(KEY); } catch (e) { /* private mode */ } location.replace('/kiosk'); }, after);
    return true;
  }
  function stillHere() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => backToKiosk(0), IDLE_RETURN_MS);
  }
  if (onKiosk) {
    ['pointerdown', 'keydown', 'input'].forEach((t) => document.addEventListener(t, stillHere, { passive: true }));
    stillHere();
  }

  // Make an element. attrs are properties or attributes; children are nodes or plain text.
  function el(tag, attrs) {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v === undefined || v === null || v === false) return;
      if (k === 'text') node.textContent = v;
      else if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k in node && typeof v !== 'string') node[k] = v;
      else node.setAttribute(k, v === true ? '' : String(v));
    });
    for (let i = 2; i < arguments.length; i++) {
      const c = arguments[i];
      if (c === null || c === undefined || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  async function api(method, path, body) {
    let res;
    try {
      res = await fetch('/api/sign/' + encodeURIComponent(token) + path, {
        method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin',
      });
    } catch (e) {
      return { ok: false, status: 0, data: { error: T('no_connection', 'No connection. Check the internet connection and try again.') } };
    }
    let data = null;
    try { data = await res.json(); } catch (e) { data = { error: T('went_wrong', 'Something went wrong. Please ask a member of staff.') }; }
    return { ok: res.ok, status: res.status, data };
  }

  // Sign page text in the language of the document (phase 4). Before the page has loaded, and for a
  // key the server did not send, the English text given here is used.
  const T = (key, english) => (state && state.wording && state.wording[key]) || english;
  const fillIn = (text, values) => Object.keys(values).reduce((t, k) => t.split('{{' + k + '}}').join(String(values[k])), text);

  function show(...nodes) { main.replaceChildren(...nodes); window.scrollTo(0, 0); }

  // ---- offline signing on a kiosk tablet (MVP item 12). When the connection drops after the
  // document is on screen, the steps are kept on the tablet with its own clock times, and the kiosk
  // screen sends them in one sync when the connection is back. Never on a customer's own phone.
  const OFFLINE_KEY = 'orw-offline-queue';
  const offline = { consent_at: null, marks: {} };
  const canGoOffline = () => onKiosk && state && state.document;
  const noConnection = (r) => r.status === 0;
  function newSyncId() {
    const b = new Uint8Array(18);
    crypto.getRandomValues(b);
    return btoa(String.fromCharCode.apply(null, b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function keepOffline(body) {
    let q = [];
    try { q = JSON.parse(localStorage.getItem(OFFLINE_KEY) || '[]'); } catch (e) { q = []; }
    q.push({ token, body, kept_at: new Date().toISOString() });
    localStorage.setItem(OFFLINE_KEY, JSON.stringify(q));
  }
  function errorBox() { return el('p', { class: 'error', role: 'alert' }); }

  function showGone(message) {
    try { sessionStorage.removeItem(KEY); } catch (e) { /* private mode */ }
    footer.textContent = '';
    show(el('h1', { text: T('gone_title', 'This link cannot be used') }), el('p', { text: message }));
    backToKiosk(20000);
  }

  async function load() {
    const r = await api('GET', visit ? '?visit=' + encodeURIComponent(visit) : '');
    if (!r.ok) return showGone(r.data.error);
    state = r.data;
    visit = state.visit;
    try { sessionStorage.setItem(KEY, visit); } catch (e) { /* private mode */ }
    footer.textContent = state.footer;
    if (state.language) document.documentElement.lang = state.language;
    document.title = T('page_title', 'Sign your document');
    if (state.stage === 'consent') renderConsent(); else renderDocument();
  }

  function renderConsent() {
    const c = state.consent;
    const box = el('input', { type: 'checkbox', id: 'agree' });
    const err = errorBox();
    show(
      el('h1', { text: c.title }),
      el('p', { text: c.body }),
      el('label', { class: 'check', for: 'agree' }, box, el('span', { text: c.checkbox })),
      err,
      el('div', { class: 'buttons' },
        el('button', { type: 'button', text: c.continue_button, onclick: async () => {
          if (!box.checked) { err.textContent = T('agree_missing', 'Please tick the box to agree before you continue.'); box.focus(); return; }
          const r = await api('POST', '/events', { type: 'consent.accepted', agree: true });
          if (!r.ok) { if (r.status === 410) return showGone(r.data.error); err.textContent = r.data.error; return; }
          state = r.data;
          offline.consent_at = new Date().toISOString();
          renderDocument();
        } }),
        el('button', { type: 'button', class: 'secondary', text: c.paper_button, onclick: async () => {
          const r = await api('POST', '/events', { type: 'consent.declined' });
          if (!r.ok) { if (r.status === 410) return showGone(r.data.error); err.textContent = r.data.error; return; }
          show(el('h1', { text: c.title }), el('p', { text: r.data.message }));
          backToKiosk(20000);
        } }),
      ),
    );
  }

  // ---- signature pad: pen strokes as whole number points [x, y, ms since the first touch]
  function makePad(w) {
    const canvas = el('canvas', { class: 'pad', role: 'img', 'aria-label': w.pad_label });
    const live = el('p', { class: 'sr', 'aria-live': 'polite' });
    const strokes = [];
    let t0 = null; let current = null;
    function size() {
      const r = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.round(r.width));
      canvas.height = Math.max(1, Math.round(r.height));
      redraw();
    }
    function ctx() { const x = canvas.getContext('2d'); x.lineWidth = 2.5; x.lineCap = 'round'; x.lineJoin = 'round'; x.strokeStyle = '#111'; return x; }
    function redraw() {
      const x = ctx();
      x.clearRect(0, 0, canvas.width, canvas.height);
      for (const s of strokes) { x.beginPath(); s.forEach((p, i) => (i ? x.lineTo(p[0], p[1]) : x.moveTo(p[0], p[1]))); if (s.length === 1) x.lineTo(s[0][0] + 0.1, s[0][1]); x.stroke(); }
    }
    function point(e) {
      const r = canvas.getBoundingClientRect();
      const px = Math.min(canvas.width, Math.max(0, Math.round(e.clientX - r.left)));
      const py = Math.min(canvas.height, Math.max(0, Math.round(e.clientY - r.top)));
      if (t0 === null) t0 = e.timeStamp;
      return [px, py, Math.min(3600000, Math.max(0, Math.round(e.timeStamp - t0)))];
    }
    canvas.addEventListener('pointerdown', (e) => { e.preventDefault(); canvas.setPointerCapture(e.pointerId); current = [point(e)]; strokes.push(current); redraw(); });
    canvas.addEventListener('pointermove', (e) => {
      if (!current) return;
      const p = point(e); const last = current[current.length - 1];
      if (p[0] !== last[0] || p[1] !== last[1]) { current.push(p); redraw(); }
    });
    const end = () => { if (current) { current = null; live.textContent = w.signature_added || 'Signature added'; } };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    window.addEventListener('resize', () => { if (!strokes.length) size(); });
    return {
      node: el('div', {}, el('p', { text: w.pad_label }), canvas, live),
      clear() { strokes.length = 0; t0 = null; redraw(); live.textContent = w.signature_cleared || 'Signature cleared'; },
      size,
      value() { return { method: 'drawn', width: canvas.width, height: canvas.height, strokes: strokes.map((s) => s.slice()) }; },
      empty() { return !strokes.length; },
    };
  }

  // ---- the device condition staff wrote down (phase 4), shown above the document with one tick.
  // Returns { node, box } or null when there is none.
  function conditionSection(c) {
    if (!c) return null;
    const cw = c.wording;
    const rows = el('dl', { class: 'condition-list' },
      el('dt', { text: cw.power_label }), el('dd', { text: c.power_on_label }),
      el('dt', { text: cw.damage_label }),
      c.damage.length ? el('dd', {}, el('ul', {}, ...c.damage.map((d) => el('li', { text: d.note ? d.label + ': ' + d.note : d.label })))) : el('dd', { text: cw.no_damage }),
      el('dt', { text: cw.untested_label }), el('dd', { text: c.untested.length ? c.untested.map((f) => f.label).join(', ') : cw.none_listed }),
      c.notes ? el('dt', { text: cw.notes_label }) : null, c.notes ? el('dd', { class: 'notes', text: c.notes }) : null);
    let photos = null;
    if (c.photos.length) {
      photos = el('div', {}, el('h3', { text: cw.photos_label }),
        el('ul', { class: 'photos' }, ...c.photos.map((p, i) => el('li', {}, el('img', {
          src: '/api/sign/' + encodeURIComponent(token) + '/photos/' + encodeURIComponent(p.id), loading: 'lazy', width: String(p.width), height: String(p.height),
          alt: cw.photo_alt.replace('{{n}}', String(i + 1)).replace('{{count}}', String(c.photos.length)),
        })))));
    }
    const box = el('input', { type: 'checkbox', id: 'condition-ok' });
    const node = el('section', { class: 'condition', 'aria-labelledby': 'condition-title' },
      el('h2', { id: 'condition-title', text: c.title }), el('p', { text: c.intro }), rows, photos,
      el('label', { class: 'check', for: 'condition-ok' }, box, el('span', { text: cw.ack })));
    box.addEventListener('change', () => node.classList.toggle('marked', box.checked));
    return { node, box };
  }

  // ---- other people signing (phase 4): after the customer, each other signer types their name,
  // signs (drawn, or typed when the shop allows it) and ticks one box. Returns null when nobody else
  // signs, or { node, pads, check(), value() }.
  function otherSignersSection(o, w) {
    if (!o) return null;
    const cw = o.wording;
    const fill = (t, n) => t.split('{{n}}').join(String(n));
    const people = o.signers.map((p) => {
      const id = 'o' + p.n;
      const name = el('input', { id: id + '-name', autocomplete: 'off' });
      const box = el('input', { type: 'checkbox', id: id + '-ok' });
      const pad = makePad(w);
      const typedText = el('input', { id: id + '-mark', autocomplete: 'off' });
      const typedPreview = el('p', { class: 'typed-mark', 'aria-hidden': 'true' });
      typedText.addEventListener('input', () => { typedPreview.textContent = typedText.value; });
      const typedBox = el('input', { type: 'checkbox', id: id + '-typed-ok' });
      const typedArea = el('div', { hidden: true },
        el('label', { for: id + '-mark', text: w.other_typed_mark_label || 'Signature, typed' }), typedText, typedPreview,
        el('label', { class: 'check', for: id + '-typed-ok' }, typedBox, el('span', { text: w.typed_confirm })));
      let method = 'drawn';
      const drawnArea = el('div', {}, pad.node, el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'secondary', text: w.clear_button, onclick: () => pad.clear() })));
      const toggle = el('button', { type: 'button', class: 'secondary', text: w.typed_switch, onclick: () => {
        method = method === 'drawn' ? 'typed' : 'drawn';
        drawnArea.hidden = method !== 'drawn'; typedArea.hidden = method !== 'typed';
        toggle.textContent = method === 'drawn' ? w.typed_switch : w.drawn_switch;
        if (method === 'typed') typedText.focus(); else pad.size();
      } });
      const node = el('section', { class: 'other-signer', 'aria-labelledby': id + '-title' },
        el('h3', { id: id + '-title', text: p.heading }),
        el('label', { class: 'check', for: id + '-ok' }, box, el('span', { text: cw.confirm })),
        el('div', { class: 'field' }, el('label', { for: id + '-name', text: cw.name_label }), name),
        drawnArea, typedArea,
        state.allow_typed ? el('div', { class: 'buttons' }, toggle) : null);
      box.addEventListener('change', () => node.classList.toggle('marked', box.checked));
      return {
        p, node, pad,
        // The first thing missing for this person, with the element to focus, or null.
        missing() {
          if (!box.checked) return { text: fill(cw.confirm_missing, p.n), focus: box };
          if (!name.value.trim()) return { text: fill(cw.name_missing, p.n), focus: name };
          if (method === 'drawn' && pad.empty()) return { text: fill(cw.empty_pad, p.n), focus: null };
          return null;
        },
        value() {
          return {
            typed_name: name.value, confirmed: box.checked,
            signature: method === 'drawn' ? pad.value() : { method: 'typed', text: typedText.value, confirmed: typedBox.checked, confirm_label: w.typed_confirm },
          };
        },
      };
    });
    return {
      node: el('section', { class: 'other-signers', 'aria-labelledby': 'others-title' },
        el('h2', { id: 'others-title', text: o.title }), el('p', { text: o.intro }), ...people.map((x) => x.node)),
      sizePads() { people.forEach((x) => x.pad.size()); },
      missing() { for (const x of people) { const m = x.missing(); if (m) return m; } return null; },
      value() { return people.map((x) => x.value()); },
      hash: o.hash,
    };
  }

  // <conditions> Conditional blocks (phase 4). Kept in step with met() and visibility() in
  // src/conditions.js; test/conditions.test.js runs this copy and the server copy on the same cases.
  function showIfMet(cond, value) {
    const filled = !(value === null || value === undefined || value === '');
    if (cond.op === 'filled') return filled;
    if (cond.op === 'empty') return !filled;
    const hit = filled && cond.values.some((x) => String(x) === String(value));
    if (cond.op === 'is') return hit;
    if (cond.op === 'is_not') return filled && !hit;
    return false;
  }
  // items: [{ b, shown }] in block order. valueOf(id) gives the customer's answer, or undefined when
  // the field is not on the page (left out because staff answers hid it). Sets shown on each item.
  function applyConditions(items, valueOf) {
    const hidden = new Set();
    for (const it of items) {
      let shown = true;
      if (it.b.show_if) {
        const v = valueOf(it.b.show_if.field);
        shown = v !== undefined && !hidden.has(it.b.show_if.field) && showIfMet(it.b.show_if, v);
      }
      if (it.b.type === 'field' && !shown) hidden.add(it.b.id);
      it.shown = shown;
    }
    return items;
  }
  // </conditions>

  // A typed number as the server reads it, so "07" meets a condition on 7.
  function answerOf(b, input) {
    const v = input.value.trim();
    if (b.kind === 'number' && /^-?\d{1,15}$/.test(v)) return String(Number(v));
    return v;
  }

  function renderDocument() {
    const d = state.document; const w = state.wording;
    const marks = Object.assign({}, state.marks);
    const err = errorBox();
    const customer = {};
    const parts = [el('p', { text: w.top_line }), el('h1', { text: d.title })];
    const cond = conditionSection(state.condition);
    if (cond) parts.push(cond.node);
    let sigBlock = null;
    // Each block's node, so blocks with a condition can be shown or hidden as the customer answers.
    const items = [];
    const fieldBlocks = {};

    for (const b of d.blocks) {
      const before = parts.length;
      if (b.type === 'heading') parts.push(el('h2', { text: b.text }));
      else if (b.type === 'paragraph') parts.push(el('p', { text: b.text }));
      else if (b.type === 'field' && b.filled_by !== 'customer') parts.push(el('p', {}, el('strong', { text: b.label + ': ' }), b.value === null || b.value === undefined ? w.empty_value : String(b.value)));
      else if (b.type === 'field') {
        const id = 'f-' + b.id;
        let input;
        if (b.kind === 'choice') input = el('select', { id }, el('option', { value: '', text: '' }), ...b.options.map((o) => el('option', { value: o, text: o })));
        else input = el('input', { id, type: b.kind === 'date' ? 'date' : 'text', inputmode: b.kind === 'number' ? 'numeric' : null, autocomplete: 'off' });
        customer[b.id] = input;
        fieldBlocks[b.id] = b;
        input.addEventListener('input', refresh);
        input.addEventListener('change', refresh);
        parts.push(el('div', { class: 'field' }, el('label', { for: id, text: b.label + (b.required ? '' : ' ' + (w.optional || '(optional)')) }), input));
      } else if (b.type === 'clause') {
        const item = el('li', { class: 'check clause' + (marks[b.id] ? ' marked' : '') });
        const num = el('span', { class: 'num' });
        const boxLabel = el('label', { for: 'c-' + b.id, class: 'sr' });
        const text = el('span', {}, num, b.text);
        if (b.ack === 'checkbox') {
          const box = el('input', { type: 'checkbox', id: 'c-' + b.id, checked: !!marks[b.id], disabled: !!marks[b.id] });
          box.addEventListener('change', async () => {
            if (!box.checked) return;
            box.disabled = true;
            const at = new Date().toISOString();
            const r = await api('POST', '/events', { type: 'clause.marked', clause: b.id });
            if (noConnection(r) && canGoOffline()) { offline.marks[b.id] = { clause: b.id, at }; marks[b.id] = 'ticked'; item.classList.add('marked'); return; }
            if (!r.ok) { box.checked = false; box.disabled = false; if (r.status === 410) return showGone(r.data.error); err.textContent = r.data.error; return; }
            marks[b.id] = 'ticked'; item.classList.add('marked');
          });
          item.append(boxLabel, box, text);
        } else if (b.ack === 'initials') {
          const id = 'i-' + b.id;
          const input = el('input', { id, maxlength: 6, autocomplete: 'off', value: marks[b.id] || '', disabled: !!marks[b.id] });
          const add = el('button', { type: 'button', class: 'secondary', text: w.add_initials || 'Add initials', disabled: !!marks[b.id], onclick: async () => {
            const at = new Date().toISOString();
            const r = await api('POST', '/events', { type: 'clause.marked', clause: b.id, initials: input.value });
            if (noConnection(r) && canGoOffline() && /^\p{L}[\p{L}\p{M}. '-]{0,5}$/u.test(input.value.trim())) {
              offline.marks[b.id] = { clause: b.id, initials: input.value.trim(), at };
              marks[b.id] = input.value; input.disabled = true; add.disabled = true; item.classList.add('marked'); return;
            }
            if (!r.ok) { if (r.status === 410) return showGone(r.data.error); err.textContent = r.data.error; input.focus(); return; }
            marks[b.id] = input.value; input.disabled = true; add.disabled = true; item.classList.add('marked');
          } });
          item.append(el('div', {}, text, el('div', { class: 'initials' }, el('label', { for: id, text: w.initials_label }), input, add)));
        } else item.append(text);
        parts.push(el('ul', { class: 'clause' }, item));
        items.push({ b, node: parts[parts.length - 1], num, boxLabel });
        continue;
      } else if (b.type === 'signature') sigBlock = b;
      if (parts.length > before) items.push({ b, node: parts[parts.length - 1] });
    }

    // Show or hide blocks with a condition, and number the points the customer can see.
    function refresh() {
      applyConditions(items, (id) => (customer[id] ? answerOf(fieldBlocks[id], customer[id]) : undefined));
      const clauses = items.filter((it) => it.b.type === 'clause' && it.shown);
      for (const it of items) {
        it.node.hidden = !it.shown;
        if (it.num) {
          const k = clauses.indexOf(it) + 1;
          it.num.textContent = k ? fillIn(w.point_of || 'Point {{n}} of {{count}}', { n: k, count: clauses.length }) + (it.b.required ? '' : ' ' + (w.optional || '(optional)')) + '. ' : '';
          it.boxLabel.textContent = fillIn(w.point || 'Point {{n}}', { n: k });
        }
      }
    }
    const shownNow = (b) => { const it = items.find((x) => x.b === b); return !it || it.shown; };
    refresh();

    // Signature: the typed name, then a drawn or typed mark. Both paths sit on this screen.
    const nameInput = el('input', { id: 'typed-name', autocomplete: 'name' });
    const pad = makePad(w);
    const typedText = el('input', { id: 'typed-mark', autocomplete: 'off' });
    const typedPreview = el('p', { class: 'typed-mark', 'aria-hidden': 'true' });
    typedText.addEventListener('input', () => { typedPreview.textContent = typedText.value; });
    const typedBox = el('input', { type: 'checkbox', id: 'typed-ok' });
    const typedArea = el('div', { hidden: true },
      el('label', { for: 'typed-mark', text: w.typed_mark_label || 'Your signature, typed' }), typedText, typedPreview,
      el('label', { class: 'check', for: 'typed-ok' }, typedBox, el('span', { text: w.typed_confirm })));
    let method = 'drawn';
    const drawnArea = el('div', {}, pad.node, el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'secondary', text: w.clear_button, onclick: () => pad.clear() })));
    const toggle = el('button', { type: 'button', class: 'secondary', text: w.typed_switch, onclick: () => {
      method = method === 'drawn' ? 'typed' : 'drawn';
      drawnArea.hidden = method !== 'drawn'; typedArea.hidden = method !== 'typed';
      toggle.textContent = method === 'drawn' ? w.typed_switch : w.drawn_switch;
      if (method === 'typed') typedText.focus(); else pad.size();
    } });

    const others = otherSignersSection(state.other_signers, w);

    const signButton = el('button', { type: 'button', text: w.sign_button, onclick: async () => {
      err.textContent = '';
      if (cond && !cond.box.checked) { err.textContent = state.condition.wording.ack_missing; cond.box.focus(); return; }
      if (method === 'drawn' && pad.empty()) { err.textContent = w.empty_pad; return; }
      const gap = others ? others.missing() : null;
      if (gap) { err.textContent = gap.text; if (gap.focus) gap.focus.focus(); return; }
      const fields = {};
      Object.entries(customer).forEach(([id, input]) => { if (input.value !== '' && shownNow(fieldBlocks[id])) fields[id] = input.value; });
      const signature = method === 'drawn' ? pad.value() : { method: 'typed', text: typedText.value, confirmed: typedBox.checked, confirm_label: w.typed_confirm };
      signButton.disabled = true;
      const payload = { fields, typed_name: nameInput.value, signature, button_label: w.sign_button };
      if (cond) { payload.condition_ack = cond.box.checked; payload.condition_hash = state.condition.hash; }
      if (others) { payload.other_signers = others.value(); payload.other_signers_hash = others.hash; }
      const r = Object.keys(offline.marks).length ? { ok: false, status: 0, data: {} } : await api('POST', '/complete', payload);
      signButton.disabled = false;
      if (noConnection(r) && canGoOffline()) {
        // Required points not marked yet are checked here the same way the app checks them.
        const missing = d.blocks.filter((b) => b.type === 'clause' && b.required && b.ack !== 'none' && !marks[b.id] && shownNow(b));
        if (missing.length) { err.textContent = w.clause_not_marked; return; }
        if (!nameInput.value.trim() && sigBlock && sigBlock.typed_name_required) { err.textContent = w.name_missing || 'Your full name is missing'; nameInput.focus(); return; }
        try {
          keepOffline({ ...payload, sync_id: newSyncId(), version_hash: d.version_hash, consent_at: offline.consent_at || new Date().toISOString(), marks: Object.values(offline.marks), signed_at: new Date().toISOString() });
        } catch (e) { err.textContent = w.keep_failed || 'This tablet could not keep the signing. Please ask a member of staff.'; return; }
        return renderOfflineDone();
      }
      if (!r.ok) { if (r.status === 410) return showGone(r.data.error); err.textContent = r.data.error; return; }
      renderDone(r.data);
    } });

    parts.push(
      el('h2', { text: sigBlock ? sigBlock.label : (w.signature_heading || 'Signature') }),
      el('div', { class: 'field' }, el('label', { for: 'typed-name', text: w.typed_name_label }), nameInput),
      drawnArea, typedArea,
      state.allow_typed ? el('div', { class: 'buttons' }, toggle) : null,
      others ? others.node : null,
      el('p', { text: w.above_button }),
      err,
      el('div', { class: 'buttons' }, signButton),
    );
    show(...parts.filter(Boolean));
    pad.size();
    if (others) others.sizePads();
  }

  function renderOfflineDone() {
    try { sessionStorage.removeItem(KEY); } catch (e) { /* private mode */ }
    show(
      el('h1', { text: T('offline_title', 'Thank you, you have signed') }),
      el('p', { text: T('offline_body', 'This tablet has no internet connection right now, so your signed document is kept on it and will be sent to the shop as soon as the connection is back.') }),
      el('p', { class: 'muted', text: T('offline_copy', 'Ask a member of staff if you would like your copy.') }),
    );
    backToKiosk(20000);
  }

  function renderDone(done) {
    try { sessionStorage.removeItem(KEY); } catch (e) { /* private mode */ }
    const w = done.wording;
    // Parts that do not apply are null and left out (a null child would show as the word null).
    show(...[
      el('h1', { text: w.title }),
      el('p', { text: w.body }),
      el('p', { class: 'code', text: done.verify_code }),
      el('p', { class: 'hash' }, T('record_hash_label', 'Record hash') + ': ', done.record_hash),
      // The customer's copy as a PDF, from the same link until it expires. Never on a shop tablet.
      done.copy_until && !onKiosk ? el('p', { class: 'buttons' }, el('a', { class: 'button', href: `/api/sign/${encodeURIComponent(token)}/pdf`, download: `signed-copy-${done.verify_code}.pdf`, text: w.download })) : null,
      el('p', { class: 'muted', text: onKiosk ? w.copy_kiosk : w.copy }),
      // The public verify page for this code (MVP item 11). Not on a shop tablet: the tablet stays on the sign screens.
      w.verify && !done.kiosk && !onKiosk ? el('p', null, el('a', { href: `/verify/${encodeURIComponent(done.verify_code)}`, rel: 'noreferrer', text: w.verify })) : null,
      done.kiosk || onKiosk ? el('p', { text: w.kiosk }) : null,
    ].filter(Boolean));
    if (backToKiosk(20000)) return;
    if (done.kiosk) setTimeout(() => { footer.textContent = ''; show(el('p', { text: T('thank_you', 'Thank you.') })); }, 20000);
  }

  load();
})();
