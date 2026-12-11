// Kiosk screen for a shop tablet (MVP item 9). The tablet signs in with its own kiosk key, kept in
// this browser only. It shows a welcome screen, asks the app every few seconds whether staff sent
// a document to it, and opens the sign page when they did. It never shows customer details itself,
// and nothing from the last customer stays on screen: the sign page sends the tablet back here.
// Every text is set with textContent, never as HTML.
'use strict';
(function () {
  const KEY = 'orw-kiosk';
  const main = document.getElementById('main');
  const banner = document.getElementById('banner');
  const corner = document.getElementById('corner');
  let key = null;
  try { key = localStorage.getItem(KEY); } catch (e) { key = null; }
  let info = null;
  let timer = null;
  let leaving = false;

  function el(tag, attrs) {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v === undefined || v === null || v === false) return;
      if (k === 'text') node.textContent = v;
      else if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : String(v));
    });
    for (let i = 2; i < arguments.length; i++) {
      const c = arguments[i];
      if (c === null || c === undefined || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }
  const show = (...nodes) => main.replaceChildren(...nodes);

  async function api(method, path, body) {
    let res;
    try {
      res = await fetch('/api/kiosk' + path, {
        method, credentials: 'same-origin', cache: 'no-store',
        headers: Object.assign({ authorization: 'Kiosk ' + key }, body ? { 'content-type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) { return { ok: false, status: 0, data: {} }; }
    let data = {};
    try { data = await res.json(); } catch (e) { data = {}; }
    return { ok: res.ok, status: res.status, data };
  }

  function notKiosk(text) {
    clearTimeout(timer);
    try { localStorage.removeItem(KEY); } catch (e) { /* nothing kept */ }
    corner.hidden = true;
    show(el('h1', { text: 'Kiosk' }), el('p', { text }), el('p', null, el('a', { href: '/#/kiosk', text: 'Open the staff app' })));
  }

  function idle() {
    if (leaving) return;
    show(el('h1', { text: info.wording.idle }));
  }

  // Ask for the next document. A new link token comes back once; the sign page takes over.
  async function poll() {
    clearTimeout(timer);
    if (leaving) return;
    if (document.visibilityState === 'hidden') { timer = setTimeout(poll, info.poll_ms); return; }
    const r = await api('GET', '/next');
    if (r.status === 401) return notKiosk(info.wording.revoked);
    if (!r.ok) { banner.textContent = info.wording.offline; banner.hidden = false; timer = setTimeout(poll, info.poll_ms); return; }
    banner.hidden = true;
    if (queued().length) await syncQueue();
    if (r.data.token) { location.replace('/s/' + encodeURIComponent(r.data.token)); return; }
    timer = setTimeout(poll, info.poll_ms);
  }

  // The hidden staff corner: three taps within three seconds, or one press from a keyboard.
  let taps = [];
  corner.addEventListener('click', (ev) => {
    if (!info || leaving) return;
    const t = Date.now();
    taps = taps.filter((x) => t - x < 3000).concat(t);
    if (ev.detail === 0 || taps.length >= 3) { taps = []; showLeave(); }
  });

  function showLeave() {
    leaving = true;
    clearTimeout(timer);
    const email = el('input', { type: 'email', id: 'leave-email', autocomplete: 'username', required: true });
    const password = el('input', { type: 'password', id: 'leave-password', autocomplete: 'current-password', required: true });
    const code = el('input', { id: 'leave-code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 11 });
    const err = el('p', { class: 'error', role: 'alert' });
    const form = el('form', { class: 'leave stack', onsubmit: async (ev) => {
      ev.preventDefault();
      err.textContent = '';
      const r = await api('POST', '/leave', { email: email.value, password: password.value, code: code.value || undefined });
      password.value = ''; code.value = '';
      if (r.ok) {
        try { localStorage.removeItem(KEY); } catch (e) { /* nothing kept */ }
        location.replace('/#/kiosk');
        return;
      }
      err.textContent = r.status === 0 ? 'Cannot reach the app. Check the internet connection and try again.' : (r.data.error || 'Could not leave kiosk mode.');
    } },
    el('div', { class: 'field' }, el('label', { for: 'leave-email', text: 'Email' }), email),
    el('div', { class: 'field' }, el('label', { for: 'leave-password', text: 'Password' }), password),
    el('div', { class: 'field' }, el('label', { for: 'leave-code', text: 'Code from your authenticator app, if you use two-step sign in' }), code),
    err,
    el('div', { class: 'row' },
      el('button', { type: 'submit', text: 'Leave kiosk mode' }),
      el('button', { type: 'button', class: 'secondary', text: 'Cancel', onclick: () => { leaving = false; idle(); poll(); } })));
    show(el('h1', { text: info.wording.leave_title }), el('p', { text: info.wording.leave_body }), form);
    email.focus();
  }

  // Keep the screen on while the kiosk waits, where the browser allows it.
  async function stayAwake() {
    try { if (navigator.wakeLock && document.visibilityState === 'visible') await navigator.wakeLock.request('screen'); } catch (e) { /* not allowed here */ }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { stayAwake(); if (info && !leaving) poll(); } });

  // Offline signing (MVP item 12): signings finished while the tablet had no connection wait in
  // this browser's storage until they are sent. Each one is removed only once the app has it.
  const QUEUE = 'orw-offline-queue';
  function queued() { try { return JSON.parse(localStorage.getItem(QUEUE) || '[]'); } catch (e) { return []; } }
  let syncing = false;
  async function syncQueue() {
    if (syncing) return;
    syncing = true;
    try {
      const items = queued();
      for (const item of items) {
        let res = null;
        try {
          res = await fetch('/api/sign/' + encodeURIComponent(item.token) + '/sync', { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(item.body) });
        } catch (e) { break; } // still offline
        if (res.ok) {
          const left = queued().filter((x) => x.body.sync_id !== item.body.sync_id);
          try { localStorage.setItem(QUEUE, JSON.stringify(left)); } catch (e) { /* kept */ }
        }
      }
    } finally { syncing = false; }
    const n = queued().length;
    if (n) { banner.textContent = n === 1 ? 'One signing is waiting on this tablet and will be sent when the connection is back.' : n + ' signings are waiting on this tablet and will be sent when the connection is back.'; banner.hidden = false; }
  }
  window.addEventListener('online', syncQueue);

  // Keep the kiosk files on the tablet, so the screens still open without a connection.
  if ('serviceWorker' in navigator) { try { navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {}); } catch (e) { /* not available */ } }

  async function start() {
    if (!key) return notKiosk('This tablet is not a kiosk. A manager can start kiosk mode from the staff app, on the Kiosk screen.');
    const r = await api('GET', '/me');
    if (r.status === 401) return notKiosk('This tablet is no longer a kiosk. A member of staff can start kiosk mode again from the staff app.');
    if (!r.ok) { show(el('h1', { text: 'Kiosk' })); banner.textContent = 'No internet right now. The kiosk starts when the connection is back.'; banner.hidden = false; timer = setTimeout(start, 5000); return; }
    banner.hidden = true;
    info = r.data;
    idle();
    stayAwake();
    await syncQueue();
    poll();
  }
  start();
})();
