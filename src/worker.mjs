// OpenRepair Waivers on Cloudflare (the one click "Deploy to Cloudflare" version).
// Static files (public/) are served by Cloudflare directly; the API and health check come here.
// All data lives in one Durable Object with built in SQLite: one shop per deployment, nothing to set up.
import { DurableObject } from 'cloudflare:workers';
import { setDriver, migrate } from './db.js';
import { durableDriver } from './drivers/durable.js';
import { handle } from './app.js';
import { seed } from './templates.js';
import { runDue, nextDue } from './connectors.js';

export class Shop extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    setDriver(durableDriver(ctx.storage));
    migrate();
    seed();
  }

  async fetch(request) {
    const res = await handle(request, (pathname) => this.env.ASSETS.fetch(new URL(pathname, request.url)), request.headers.get('cf-connecting-ip') || '');
    await this.schedule();
    return res;
  }

  // One alarm at a time, kept at the earliest delivery that is due (webhooks, email copies,
  // OpenRepairPOS notes). The alarm sends up to 20, catches every error itself and sets the next one.
  async schedule() {
    try {
      const due = nextDue();
      if (!due) return;
      const at = Math.max(Date.now(), Date.parse(due));
      const current = await this.ctx.storage.getAlarm();
      if (current === null || current > at) await this.ctx.storage.setAlarm(at);
    } catch (e) { console.error('Could not set the delivery alarm', e && e.message); }
  }

  async alarm() {
    try { await runDue(); } catch (e) { console.error('Delivery run failed', e && e.message); }
    await this.schedule();
  }
}

export default {
  fetch(request, env) {
    return env.SHOP.get(env.SHOP.idFromName('shop')).fetch(request);
  },
};
