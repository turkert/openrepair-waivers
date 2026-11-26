// Staff app. Grows screen by screen with the MVP build order.
(function () {
  const form = document.getElementById('supplier-search');
  if (!form) return;
  let searchUrl = null;
  fetch('/api/supplier').then((r) => (r.ok ? r.json() : null)).then((s) => { if (s) searchUrl = s.search_url; }).catch(() => {});
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = form.q.value.trim();
    if (!q || !searchUrl) return;
    window.open(searchUrl.replace('{query}', encodeURIComponent(q.slice(0, 200))), '_blank', 'noopener');
  });
})();
