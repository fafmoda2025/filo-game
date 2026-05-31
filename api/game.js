// ╔══════════════════════════════════════════════════════════╗
// ║  api/game.js — Vercel Serverless Function (v4)          ║
// ║  Env vars necessarie su Vercel:                         ║
// ║    SHOPIFY_STORE_DOMAIN  = tuonegozio.myshopify.com     ║
// ║    SHOPIFY_ADMIN_TOKEN   = atkn_... oppure shpat_...    ║
// ║    GAME_SECRET           = stringa random (== Liquid)   ║
// ╚══════════════════════════════════════════════════════════╝

const STORE   = process.env.SHOPIFY_STORE_DOMAIN;
const TOKEN   = process.env.SHOPIFY_ADMIN_TOKEN;
const SECRET  = process.env.GAME_SECRET;
const API_VER = '2024-01';
const BASE    = `https://${STORE}/admin/api/${API_VER}`;

/* ── Shopify fetch ── */
async function sf(path, method = 'GET', body = null) {
  const opts = {
    method,
    headers: { 'X-Shopify-Access-Token': TOKEN, 'Content-Type': 'application/json' },
  };
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(`${BASE}${path}`, opts);
  if (!r.ok) throw new Error(`Shopify ${r.status}: ${await r.text()}`);
  return r.json();
}

/* ── Customer metafields (namespace: filo_game) ── */
async function getMeta(cid) {
  const d = await sf(`/customers/${cid}/metafields.json?namespace=filo_game`);
  const m = {};
  for (const x of d.metafields) m[x.key] = x;
  return m;
}

async function setMeta(cid, key, value) {
  const existing = (await sf(
    `/customers/${cid}/metafields.json?namespace=filo_game&key=${key}`
  )).metafields[0];
  const payload = {
    metafield: {
      namespace: 'filo_game',
      key,
      value: typeof value === 'string' ? value : JSON.stringify(value),
      type: typeof value === 'string' ? 'single_line_text_field' : 'json',
    },
  };
  if (existing) {
    return sf(`/metafields/${existing.id}.json`, 'PUT', { metafield: { id: existing.id, value: payload.metafield.value, type: payload.metafield.type } });
  }
  return sf(`/customers/${cid}/metafields.json`, 'POST', payload);
}

/* ── Genera discount code univoco ──
   kind: 'fixed'      → importo fisso in € (amount)
         'percent'    → percentuale (amount = 10 per 10%)
         'shipping'   → spedizione gratis (100%)
*/
async function createDiscount(cid, kind, amount) {
  const tag = kind.toUpperCase().slice(0, 5);
  const code = `FILO-${tag}-${cid}-${Date.now()}`;

  let rule;
  if (kind === 'fixed') {
    rule = {
      title: `Filo Rimborso ${code}`,
      target_type: 'line_item',
      target_selection: 'all',
      allocation_method: 'across',
      value_type: 'fixed_amount',
      value: `-${Number(amount).toFixed(2)}`,
      customer_selection: 'prerequisite',
      prerequisite_customer_ids: [parseInt(cid)],
      once_per_customer: true,
      usage_limit: 1,
      starts_at: new Date().toISOString(),
    };
  } else if (kind === 'percent') {
    rule = {
      title: `Filo Sconto${amount} ${code}`,
      target_type: 'line_item',
      target_selection: 'all',
      allocation_method: 'across',
      value_type: 'percentage',
      value: `-${Number(amount).toFixed(1)}`,
      customer_selection: 'prerequisite',
      prerequisite_customer_ids: [parseInt(cid)],
      once_per_customer: true,
      usage_limit: 1,
      starts_at: new Date().toISOString(),
    };
  } else if (kind === 'shipping') {
    rule = {
      title: `Filo Shipping ${code}`,
      target_type: 'shipping_line',
      target_selection: 'entitled',
      allocation_method: 'each',
      value_type: 'percentage',
      value: '-100.0',
      customer_selection: 'prerequisite',
      prerequisite_customer_ids: [parseInt(cid)],
      once_per_customer: true,
      usage_limit: 1,
      starts_at: new Date().toISOString(),
    };
  }

  const created = await sf('/price_rules.json', 'POST', { price_rule: rule });
  const ruleId = created.price_rule.id;
  await sf(`/price_rules/${ruleId}/discount_codes.json`, 'POST', { discount_code: { code } });
  return { code, ruleId };
}

/* ── Draft Order jackpot (articolo a €0 + spedizione gratis) ── */
async function createJackpotOrder(cid, variantId) {
  const body = {
    draft_order: {
      line_items: [{ variant_id: parseInt(variantId), quantity: 1, price: '0.00', requires_shipping: true }],
      customer: { id: parseInt(cid) },
      shipping_line: { title: 'Spedizione Jackpot — Omaggio', price: '0.00' },
      tags: 'filo-jackpot',
      note: 'Premio Jackpot — Il Filo da Torcere',
      use_customer_default_address: true,
    },
  };
  const d = await sf('/draft_orders.json', 'POST', body);
  return d.draft_order;
}

/* ── CORS ── */
function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Game-Secret');
}

/* ══════════════════════════════════════════════
   MAIN HANDLER
══════════════════════════════════════════════ */
export default async function handler(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (req.headers['x-game-secret'] !== SECRET) return res.status(401).json({ error: 'Unauthorized' });

  const { action, customerId: cid, payload = {} } = req.body;
  if (!cid) return res.status(400).json({ error: 'customerId required' });

  try {

    /* GET_WALLET */
    if (action === 'get_wallet') {
      const m = await getMeta(cid);
      return res.json({
        balance:      m.balance      ? parseFloat(JSON.parse(m.balance.value))      : 0,
        history:      m.history      ? JSON.parse(m.history.value)                  : [],
        jackpot_used: m.jackpot_used ? JSON.parse(m.jackpot_used.value)             : false,
      });
    }

    /* RECORD_CRASH → accredita rimborso sul saldo virtuale */
    if (action === 'record_crash') {
      const { betAmount } = payload;
      const m = await getMeta(cid);
      const bal = m.balance ? parseFloat(JSON.parse(m.balance.value)) : 0;
      const newBal = parseFloat((bal + betAmount).toFixed(2));
      const hist = m.history ? JSON.parse(m.history.value) : [];
      hist.unshift({
        type: 'crash',
        amount: betAmount,
        credited: betAmount,
        date: new Date().toISOString(),
        label: `Crash — rimborso €${betAmount.toFixed(2)}`,
      });
      await setMeta(cid, 'balance', newBal);
      await setMeta(cid, 'history', hist.slice(0, 50));
      return res.json({ ok: true, newBalance: newBal });
    }

    /* RECORD_WIN → genera codice sconto premio */
    if (action === 'record_win') {
      const { prizeType } = payload;
      const m = await getMeta(cid);
      const hist = m.history ? JSON.parse(m.history.value) : [];
      let codes = [];
      let label = '';

      if (prizeType === 'discount_10') {
        const { code } = await createDiscount(cid, 'percent', 10);
        codes = [code]; label = 'Sconto 10%';
      } else if (prizeType === 'shipping') {
        const { code } = await createDiscount(cid, 'shipping', 0);
        codes = [code]; label = 'Spedizione Gratuita';
      } else if (prizeType === 'shipping_discount_10') {
        const s = await createDiscount(cid, 'shipping', 0);
        const d = await createDiscount(cid, 'percent', 10);
        codes = [s.code, d.code]; label = 'Spedizione Gratis + Sconto 10%';
      }

      hist.unshift({
        type: 'win',
        prizeType,
        discountCode: codes.join(' + '),
        date: new Date().toISOString(),
        label,
        used: false,
      });
      await setMeta(cid, 'history', hist.slice(0, 50));
      return res.json({ ok: true, discountCode: codes.join(' + '), label });
    }

    /* APPLY_BALANCE → converte il saldo virtuale in un unico codice sconto */
    if (action === 'apply_balance') {
      const { amount } = payload;
      const m = await getMeta(cid);
      const bal = m.balance ? parseFloat(JSON.parse(m.balance.value)) : 0;
      if (amount > bal + 0.001) return res.status(400).json({ error: 'Saldo insufficiente' });

      const { code } = await createDiscount(cid, 'fixed', amount);
      const newBal = parseFloat((bal - amount).toFixed(2));
      const hist = m.history ? JSON.parse(m.history.value) : [];
      hist.unshift({
        type: 'redeemed',
        amount,
        discountCode: code,
        date: new Date().toISOString(),
        label: `Premio richiesto: €${amount.toFixed(2)}`,
      });
      await setMeta(cid, 'balance', newBal);
      await setMeta(cid, 'history', hist.slice(0, 50));
      return res.json({ ok: true, discountCode: code, newBalance: newBal });
    }

    /* JACKPOT_CHECKOUT → crea draft order a €0 */
    if (action === 'jackpot_checkout') {
      const { variantId } = payload;
      const m = await getMeta(cid);
      if (m.jackpot_used && JSON.parse(m.jackpot_used.value)) {
        return res.status(400).json({ error: 'Jackpot già utilizzato' });
      }
      const draft = await createJackpotOrder(cid, variantId);
      const hist = m.history ? JSON.parse(m.history.value) : [];
      hist.unshift({
        type: 'jackpot',
        variantId,
        date: new Date().toISOString(),
        label: '🎁 JACKPOT riscattato!',
      });
      await setMeta(cid, 'jackpot_used', true);
      await setMeta(cid, 'history', hist.slice(0, 50));
      return res.json({ ok: true, checkoutUrl: draft.invoice_url });
    }

    /* LIST_PRODUCTS → prodotti per il selettore jackpot */
    if (action === 'list_products') {
      const data = await sf('/products.json?status=active&limit=250&fields=id,title,image,variants');
      const products = (data.products || []).map(p => ({
        id: p.id,
        title: p.title,
        image: p.image ? p.image.src : '',
        variants: (p.variants || [])
          .filter(v => v.inventory_quantity === null || v.inventory_quantity > 0 || v.inventory_policy === 'continue')
          .map(v => ({ id: v.id, title: v.title, price: v.price })),
      })).filter(p => p.variants.length > 0);
      return res.json({ ok: true, products });
    }

    return res.status(400).json({ error: `Azione sconosciuta: ${action}` });

  } catch (err) {
    console.error('[FiloGame]', err);
    return res.status(500).json({ error: err.message });
  }
}
