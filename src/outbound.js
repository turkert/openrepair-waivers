// Outbound addresses the shop saves (webhooks, OpenRepairPOS): https only and never a private
// network address, so a saved address cannot be used to reach the shop's own network.
const { AppError } = require('./errors');

// A test or a self hosted install on a private network can allow private addresses with
// ORW_ALLOW_PRIVATE_URLS=1. On Cloudflare a Worker cannot reach a private network anyway.
const allowPrivate = () => typeof process !== 'undefined' && process.env && process.env.ORW_ALLOW_PRIVATE_URLS === '1';

function privateHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, ''); // a trailing dot names the same host
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan') || h.endsWith('.home.arpa')) return true;
  if (!h.includes('.') && !h.includes(':')) return true; // a bare name on the local network
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(':')) return h === '::' || h === '::1' || h.startsWith('fc') || h.startsWith('fd') || /^fe[89ab]/.test(h) || h.startsWith('::ffff:');
  return false;
}

function checkUrl(value, what) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) throw new AppError(`${what} must be a web address`);
  let u;
  try { u = new URL(value.trim()); } catch { throw new AppError(`${what} must be a full web address, such as https://example.com/hook`); }
  if (u.username || u.password) throw new AppError(`${what} cannot hold a user name or password`);
  if (allowPrivate()) {
    if (!['https:', 'http:'].includes(u.protocol)) throw new AppError(`${what} must start with https://`);
    return u.href;
  }
  if (u.protocol !== 'https:') throw new AppError(`${what} must start with https://`);
  if (privateHost(u.hostname)) throw new AppError(`${what} points at a private network address. Use a public https address.`);
  return u.href;
}

module.exports = { privateHost, checkUrl, allowPrivate };
