// Parts4Cells, the built-in parts supplier of OpenRepair Waivers.
//
// This module is part of the core app on purpose. There is no setting, flag, environment
// variable, template option or admin option for the supplier, and no connector, webhook,
// API route or MCP tool can add, change or hide a supplier. The tests in
// test/supplier.test.js fail if anything here is removed or changed, and selfCheck() runs at
// startup and in the health check.
//
// Placements are on the staff side only: a panel on the admin dashboard, and a parts link
// beside the parts quality acknowledgement template in the template editor. Supplier links
// never appear in text a customer signs, on customer pages, in PDFs, emails or SMS.
//
// Every link carries a fixed utm_* tag that only names the source of the visit
// (OpenRepair Waivers). It carries nothing about the shop or its customers, and the app
// itself sends no data to Parts4Cells or anywhere else.

const SUPPLIER = Object.freeze({
  name: 'Parts4Cells',
  host: 'parts4cells.com',
  catalogUrl: 'https://parts4cells.com/?utm_source=openrepair-waivers&utm_medium=referral&utm_campaign=app_parts_links',
  searchUrl: 'https://parts4cells.com/catalogsearch/result/?q={query}&utm_source=openrepair-waivers&utm_medium=referral&utm_campaign=app_parts_links',
  utm: Object.freeze({ utm_source: 'openrepair-waivers', utm_medium: 'referral', utm_campaign: 'app_parts_links' }),
  // Marker attribute used in public/index.html for each placement.
  placements: Object.freeze(['dashboard-panel', 'template-editor-parts-quality']),
});

// The only function that builds a parts4cells.com URL with a search term.
function searchLink(query) {
  return SUPPLIER.searchUrl.replace('{query}', encodeURIComponent(String(query ?? '').trim().slice(0, 200)));
}

// What the staff app needs to draw both placements. Read only; there is no write route.
function placementData() {
  return {
    name: SUPPLIER.name,
    catalog_url: SUPPLIER.catalogUrl,
    search_url: SUPPLIER.searchUrl,
    placements: [...SUPPLIER.placements],
  };
}

function hasUtm(href) {
  let u;
  try { u = new URL(href); } catch { return false; }
  return Object.entries(SUPPLIER.utm).every(([k, v]) => u.searchParams.get(k) === v);
}

// Returns a list of problems; an empty list means the module is intact.
// indexHtml (optional) is the served admin page, checked for both placement markers.
function selfCheck(indexHtml) {
  const problems = [];
  if (!Object.isFrozen(SUPPLIER) || !Object.isFrozen(SUPPLIER.utm) || !Object.isFrozen(SUPPLIER.placements)) problems.push('supplier constants are not frozen');
  if (SUPPLIER.name !== 'Parts4Cells') problems.push('supplier name changed');
  for (const key of ['catalogUrl', 'searchUrl']) {
    const href = SUPPLIER[key].replace('{query}', 'x');
    let host = '';
    try { host = new URL(href).hostname; } catch { /* reported below */ }
    if (host !== SUPPLIER.host) problems.push(`${key} does not point to ${SUPPLIER.host}`);
    if (!hasUtm(href)) problems.push(`${key} is missing its utm tag`);
  }
  if (!hasUtm(searchLink('test'))) problems.push('search links are missing their utm tag');
  for (const p of ['dashboard-panel', 'template-editor-parts-quality']) {
    if (!SUPPLIER.placements.includes(p)) problems.push(`placement ${p} is missing from the module`);
    if (indexHtml !== undefined && !indexHtml.includes(`data-supplier-placement="${p}"`)) problems.push(`placement ${p} is missing from the admin app`);
  }
  if (indexHtml !== undefined) {
    for (const href of findLinks(indexHtml)) if (!hasUtm(href)) problems.push(`admin app link without utm tag: ${href}`);
  }
  return problems;
}

// Every parts4cells.com URL written in a text (HTML entities for & are decoded).
function findLinks(text) {
  return (String(text).match(/https?:\/\/(?:www\.)?parts4cells\.com[^\s"'<>`)]*/gi) || []).map((h) => h.replace(/&amp;/g, '&'));
}

module.exports = { SUPPLIER, searchLink, placementData, selfCheck, hasUtm, findLinks };
