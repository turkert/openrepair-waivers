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
      return { ok: false, status: 0, data: { error: 'No connection. Check the internet connection and try again.' } };
    }
    let data = null;
    try { data = await res.json(); } catch (e) { data = { error: 'Something went wrong. Please ask a member of staff.' } ; }
    return { ok: res.ok, status: res.status, data };
  }

  function show(...nodes) { main.replaceChildren(...nodes); window.scrollTo(0, 0); }
  function errorBox() { return el('p', { class: 'error', role: 'alert' }); }

  function showGone(message) {
    try { sessionStorage.removeItem(KEY); } catch (e) { /* private mode */ }
    footer.textContent = '';
    show(el('h1', { text: 'This link cannot be used' }), el('p', { text: message }));
    backToKiosk(20000);
  }

  async function load() {
    const r = await api('GET', visit ? '?visit=' + encodeURIComponent(visit) : '');
    if (!r.ok) return showGone(r.data.error);
    state = r.data;
    visit = state.visit;
    try { sessionStorage.setItem(KEY, visit); } catch (e) { /* private mode */ }
    footer.textContent = state.footer;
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
          if (!box.checked) { err.textContent = 'Please tick the box to agree before you continue.'; box.focus(); return; }
          const r = await api('POST', '/events', { type: 'consent.accepted', agree: true });
          if (!r.ok) { if (r.status === 410) return showGone(r.data.error); err.textContent = r.data.error; return; }
          state = r.data;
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
    const end = () => { if (current) { current = null; live.textContent = 'Signature added'; } };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    window.addEventListener('resize', () => { if (!strokes.length) size(); });
    return {
      node: el('div', {}, el('p', { text: w.pad_label }), canvas, live),
      clear() { strokes.length = 0; t0 = null; redraw(); live.textContent = 'Signature cleared'; },
      size,
      value() { return { method: 'drawn', width: canvas.width, height: canvas.height, strokes: strokes.map((s) => s.slice()) }; },
      empty() { return !strokes.length; },
    };
  }

  function renderDocument() {
    const d = state.document; const w = state.wording;
    const marks = Object.assign({}, state.marks);
    const err = errorBox();
    const customer = {};
    const parts = [el('p', { text: w.top_line }), el('h1', { text: d.title })];
    let n = 0;
    const clauseCount = d.blocks.filter((b) => b.type === 'clause').length;
    let sigBlock = null;

    for (const b of d.blocks) {
      if (b.type === 'heading') parts.push(el('h2', { text: b.text }));
      else if (b.type === 'paragraph') parts.push(el('p', { text: b.text }));
      else if (b.type === 'field' && b.filled_by !== 'customer') parts.push(el('p', {}, el('strong', { text: b.label + ': ' }), b.value === null || b.value === undefined ? w.empty_value : String(b.value)));
      else if (b.type === 'field') {
        const id = 'f-' + b.id;
        let input;
        if (b.kind === 'choice') input = el('select', { id }, el('option', { value: '', text: '' }), ...b.options.map((o) => el('option', { value: o, text: o })));
        else input = el('input', { id, type: b.kind === 'date' ? 'date' : 'text', inputmode: b.kind === 'number' ? 'numeric' : null, autocomplete: 'off' });
        customer[b.id] = input;
        parts.push(el('div', { class: 'field' }, el('label', { for: id, text: b.label + (b.required ? '' : ' (optional)') }), input));
      } else if (b.type === 'clause') {
        n += 1;
        const item = el('li', { class: 'check clause' + (marks[b.id] ? ' marked' : '') });
        const num = el('span', { class: 'num', text: 'Point ' + n + ' of ' + clauseCount + (b.required ? '' : ' (optional)') + '. ' });
        const text = el('span', {}, num, b.text);
        if (b.ack === 'checkbox') {
          const box = el('input', { type: 'checkbox', id: 'c-' + b.id, checked: !!marks[b.id], disabled: !!marks[b.id] });
          box.addEventListener('change', async () => {
            if (!box.checked) return;
            box.disabled = true;
            const r = await api('POST', '/events', { type: 'clause.marked', clause: b.id });
            if (!r.ok) { box.checked = false; box.disabled = false; if (r.status === 410) return showGone(r.data.error); err.textContent = r.data.error; return; }
            marks[b.id] = 'ticked'; item.classList.add('marked');
          });
          item.append(el('label', { for: 'c-' + b.id, class: 'sr', text: 'Point ' + n }), box, text);
        } else if (b.ack === 'initials') {
          const id = 'i-' + b.id;
          const input = el('input', { id, maxlength: 6, autocomplete: 'off', value: marks[b.id] || '', disabled: !!marks[b.id] });
          const add = el('button', { type: 'button', class: 'secondary', text: 'Add initials', disabled: !!marks[b.id], onclick: async () => {
            const r = await api('POST', '/events', { type: 'clause.marked', clause: b.id, initials: input.value });
            if (!r.ok) { if (r.status === 410) return showGone(r.data.error); err.textContent = r.data.error; input.focus(); return; }
            marks[b.id] = input.value; input.disabled = true; add.disabled = true; item.classList.add('marked');
          } });
          item.append(el('div', {}, text, el('div', { class: 'initials' }, el('label', { for: id, text: w.initials_label }), input, add)));
        } else item.append(text);
        parts.push(el('ul', { class: 'clause' }, item));
      } else if (b.type === 'signature') sigBlock = b;
    }

    // Signature: the typed name, then a drawn or typed mark. Both paths sit on this screen.
    const nameInput = el('input', { id: 'typed-name', autocomplete: 'name' });
    const pad = makePad(w);
    const typedText = el('input', { id: 'typed-mark', autocomplete: 'off' });
    const typedPreview = el('p', { class: 'typed-mark', 'aria-hidden': 'true' });
    typedText.addEventListener('input', () => { typedPreview.textContent = typedText.value; });
    const typedBox = el('input', { type: 'checkbox', id: 'typed-ok' });
    const typedArea = el('div', { hidden: true },
      el('label', { for: 'typed-mark', text: 'Your signature, typed' }), typedText, typedPreview,
      el('label', { class: 'check', for: 'typed-ok' }, typedBox, el('span', { text: w.typed_confirm })));
    let method = 'drawn';
    const drawnArea = el('div', {}, pad.node, el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'secondary', text: w.clear_button, onclick: () => pad.clear() })));
    const toggle = el('button', { type: 'button', class: 'secondary', text: w.typed_switch, onclick: () => {
      method = method === 'drawn' ? 'typed' : 'drawn';
      drawnArea.hidden = method !== 'drawn'; typedArea.hidden = method !== 'typed';
      toggle.textContent = method === 'drawn' ? w.typed_switch : w.drawn_switch;
      if (method === 'typed') typedText.focus(); else pad.size();
    } });

    const signButton = el('button', { type: 'button', text: w.sign_button, onclick: async () => {
      err.textContent = '';
      if (method === 'drawn' && pad.empty()) { err.textContent = w.empty_pad; return; }
      const fields = {};
      Object.entries(customer).forEach(([id, input]) => { if (input.value !== '') fields[id] = input.value; });
      const signature = method === 'drawn' ? pad.value() : { method: 'typed', text: typedText.value, confirmed: typedBox.checked, confirm_label: w.typed_confirm };
      signButton.disabled = true;
      const r = await api('POST', '/complete', { fields, typed_name: nameInput.value, signature, button_label: w.sign_button });
      signButton.disabled = false;
      if (!r.ok) { if (r.status === 410) return showGone(r.data.error); err.textContent = r.data.error; return; }
      renderDone(r.data);
    } });

    parts.push(
      el('h2', { text: sigBlock ? sigBlock.label : 'Signature' }),
      el('div', { class: 'field' }, el('label', { for: 'typed-name', text: w.typed_name_label }), nameInput),
      drawnArea, typedArea,
      state.allow_typed ? el('div', { class: 'buttons' }, toggle) : null,
      el('p', { text: w.above_button }),
      err,
      el('div', { class: 'buttons' }, signButton),
    );
    show(...parts.filter(Boolean));
    pad.size();
  }

  function renderDone(done) {
    try { sessionStorage.removeItem(KEY); } catch (e) { /* private mode */ }
    const w = done.wording;
    // Parts that do not apply are null and left out (a null child would show as the word null).
    show(...[
      el('h1', { text: w.title }),
      el('p', { text: w.body }),
      el('p', { class: 'code', text: done.verify_code }),
      el('p', { class: 'hash' }, 'Record hash: ', done.record_hash),
      // The customer's copy as a PDF, from the same link until it expires. Never on a shop tablet.
      done.copy_until && !onKiosk ? el('p', { class: 'buttons' }, el('a', { class: 'button', href: `/api/sign/${encodeURIComponent(token)}/pdf`, download: `signed-copy-${done.verify_code}.pdf`, text: w.download })) : null,
      el('p', { class: 'muted', text: onKiosk ? w.copy_kiosk : w.copy }),
      // The public verify page for this code (MVP item 11). Not on a shop tablet: the tablet stays on the sign screens.
      w.verify && !done.kiosk && !onKiosk ? el('p', null, el('a', { href: `/verify/${encodeURIComponent(done.verify_code)}`, rel: 'noreferrer', text: w.verify })) : null,
      done.kiosk || onKiosk ? el('p', { text: w.kiosk }) : null,
    ].filter(Boolean));
    if (backToKiosk(20000)) return;
    if (done.kiosk) setTimeout(() => { footer.textContent = ''; show(el('p', { text: 'Thank you.' })); }, 20000);
  }

  load();
})();
