// The PDF check on the public verify page (MVP item 11). The rest of the page is drawn by the
// server and works with scripts blocked. The file goes to POST /api/verify/<code>/check as the
// request body; the answer is shown with textContent only.
(function () {
  'use strict';
  const MAX = 5 * 1024 * 1024;
  const box = document.getElementById('pdf-check');
  const drop = document.getElementById('drop');
  const input = document.getElementById('pdf');
  const out = document.getElementById('pdf-result');
  if (!box || !drop || !input || !out) return;
  const code = box.getAttribute('data-code');
  drop.hidden = false;

  function say(text, kind) {
    out.hidden = false;
    out.className = 'verify-status' + (kind ? ' ' + kind : '');
    out.textContent = text;
  }

  async function check(file) {
    if (!file) return;
    if (file.size > MAX) { say('This file is larger than 5 MB, so it cannot be a copy from this shop.', 'bad'); return; }
    say('Checking the file.', '');
    try {
      const r = await fetch('/api/verify/' + encodeURIComponent(code) + '/check', {
        method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: await file.arrayBuffer(),
      });
      const data = await r.json().catch(() => ({}));
      if (data.pdf && data.pdf.message) say(data.pdf.message, data.pdf.result === 'match' ? 'good' : data.pdf.result === 'record_only' ? 'warn' : 'bad');
      else say(data.error || data.message || 'The file could not be checked. Please try again.', 'bad');
    } catch (e) {
      say('The file could not be checked. Check your connection and try again.', 'bad');
    }
  }

  input.addEventListener('change', () => check(input.files && input.files[0]));
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) check(f);
  });
})();
