// api/game.js — Vercel Serverless Function
// Deploy su Vercel, imposta le env vars nel dashboard Vercel:
//   SHOPIFY_STORE_DOMAIN  = tuonegozio.myshopify.com
//   SHOPIFY_ADMIN_TOKEN   = shpat_xxxxxxxxxxxx  (dalla Custom App)
//   GAME_SECRET           = una stringa random che metti anche nel .liquid

const STORE    = process.env.SHOPIFY_STORE_DOMAIN;
const TOKEN    = process.env.SHOPIFY_ADMIN_TOKEN;
const SECRET   = process.env.GAME_SECRET;
const API_VER  = '2024-01';
const BASE     = `https://${STORE}/admin/api/${API_VER}`;

// ── Helpers ──────────────────────────────────────────────────────────────────

async function shopifyFetch(path, method = 'GET', body = null) {
  const opts = {
    method,
    headers: {
      'X-Shopify-Access-Token': TOKEN,
      'Content-Type': 'application/json',
    },
  };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${BASE}${path}`, opts);
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Shopify ${res.status}: ${txt}`);
  }
  return res.json();
}

// Legge metafield customer (namespace: filo_game)
async function getCustomerMeta(customerId) {
  const data = await shopifyFetch(
    `/customers/${customerId}/metafields.json?namespace=filo_game`
  );
  const mf = {};
  for (const m of data.metafields) mf[m.key] = m;
  return mf;
}

// Crea o aggiorna un singolo metafield
async function setMetafield(customerId, key, value, type = 'json') {
  // cerca se esiste già
  const data = await shopifyFetch(
    `/customers/${customerId}/metafields.json?namespace=filo_game&key=${key}`
  );
  const existing = data.metafields[0];
  const payload = {
    metafield: {
      namespace: 'filo_game',
      key,
      value: typeof value === 'string' ? value : JSON.stringify(value),
      type,
    },
  };
  if (existing) {
    return shopifyFetch(`/metafields/${existing.id}.json`, 'PUT', payload);
  }
  return shopifyFetch(`/customers/${customerId}/metafields.json`, 'POST', payload);
}

// Genera discount code univoco
async function createDiscountCode(customerId, type, amount) {
  const code = `FILO-${customerId}-${Date.now()}`;

  // Crea price rule
  const ruleBody = {
    price_rule: {
      title: `Filo Game - ${type}`,
      target_type: 'line_item',
      target_selection: 'all',
      allocation_method: 'across',
      value_type: type === 'shipping' ? 'percentage' : 'fixed_amount',
      value: type === 'shipping' ? '-100.0' : `-${amount}`,
      customer_selection: 'prerequisite',
      prerequisite_customer_ids: [customerId],
      once_per_customer: true,
      usage_limit: 1,
      starts_at: new Date().toISOString(),
    },
  };

  if (type === 'shipping') {
    ruleBody.price_rule.target_type = 'shipping_line';
    ruleBody.price_rule.target_selection = 'entitled';
    ruleBody.price_rule.entitled_shipping_price_check = {};
  }

  const rule = await shopifyFetch('/price_rules.json', 'POST', ruleBody);
  const ruleId = rule.price_rule.id;

  await shopifyFetch(`/price_rules/${ruleId}/discount_codes.json`, 'POST', {
    discount_code: { code },
  });

  return { code, ruleId };
}

// Crea Draft Order jackpot (prodotto gratis + spedizione gratis)
async function createJackpotDraftOrder(customerId, variantId) {
  const body = {
    draft_order: {
      line_items: [{ variant_id: variantId, quantity: 1, price: '0.00', requires_shipping: true }],
      customer: { id: customerId },
      shipping_line: {
        title: 'Spedizione Jackpot — Omaggio',
        price: '0.00',
      },
      tags: 'filo-jackpot',
      note: 'Premio Jackpot Gioco Filo da Torcere',
      use_customer_default_address: true,
    },
  };
  const data = await shopifyFetch('/draft_orders.json', 'POST', body);
  return data.draft_order;
}

// ── CORS helper ───────────────────────────────────────────────────────────────

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Game-Secret');
}

// ── Main handler ──────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // Verifica secret
  if (req.headers['x-game-secret'] !== SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { action, customerId, payload } = req.body;

  if (!customerId) return res.status(400).json({ error: 'customerId required' });

  try {
    // ── GET WALLET ──────────────────────────────────────────────────────────
    if (action === 'get_wallet') {
      const meta = await getCustomerMeta(customerId);
      return res.json({
        balance: meta.balance ? parseFloat(JSON.parse(meta.balance.value)) : 0,
        history: meta.history ? JSON.parse(meta.history.value) : [],
        jackpot_used: meta.jackpot_used ? JSON.parse(meta.jackpot_used.value) : false,
      });
    }

    // ── RECORD CRASH (perdita → rimborso saldo) ─────────────────────────────
    if (action === 'record_crash') {
      const { betAmount } = payload; // es. 3.00
      const meta = await getCustomerMeta(customerId);
      const currentBalance = meta.balance ? parseFloat(JSON.parse(meta.balance.value)) : 0;
      const newBalance = parseFloat((currentBalance + betAmount).toFixed(2));
      const history = meta.history ? JSON.parse(meta.history.value) : [];

      history.unshift({
        type: 'crash',
        amount: betAmount,
        credited: betAmount,
        date: new Date().toISOString(),
        label: `Crash — rimborso €${betAmount.toFixed(2)}`,
      });

      await setMetafield(customerId, 'balance', newBalance);
      await setMetafield(customerId, 'history', history.slice(0, 50)); // max 50 voci

      return res.json({ ok: true, newBalance });
    }

    // ── RECORD WIN (vittoria → genera codice sconto) ─────────────────────────
    if (action === 'record_win') {
      const { prizeType, betAmount } = payload;
      // prizeType: 'discount_20' | 'shipping' | 'shipping_discount_20'
      const meta = await getCustomerMeta(customerId);
      const history = meta.history ? JSON.parse(meta.history.value) : [];
      let discountCode = null;
      let label = '';

      if (prizeType === 'discount_20') {
        // Generiamo codice sconto 20% fisso come 20% del bet
        // In realtà usiamo un codice sconto con valore percentuale
        const { code } = await createDiscountCode(customerId, 'percentage_20', 20);
        discountCode = code;
        label = 'Sconto 20% — codice generato';
      } else if (prizeType === 'shipping') {
        const { code } = await createDiscountCode(customerId, 'shipping', 0);
        discountCode = code;
        label = 'Spedizione gratuita — codice generato';
      } else if (prizeType === 'shipping_discount_20') {
        // Genera due codici
        const s = await createDiscountCode(customerId, 'shipping', 0);
        const d = await createDiscountCode(customerId, 'percentage_20', 20);
        discountCode = `${s.code} + ${d.code}`;
        label = 'Spedizione gratis + Sconto 20%';
      }

      history.unshift({
        type: 'win',
        prizeType,
        discountCode,
        date: new Date().toISOString(),
        label,
        used: false,
      });

      await setMetafield(customerId, 'history', history.slice(0, 50));

      return res.json({ ok: true, discountCode, label });
    }

    // ── APPLY BALANCE (usa saldo virtuale → genera codice sconto) ───────────
    if (action === 'apply_balance') {
      const { amount } = payload; // importo da scalare
      const meta = await getCustomerMeta(customerId);
      const currentBalance = meta.balance ? parseFloat(JSON.parse(meta.balance.value)) : 0;

      if (amount > currentBalance) {
        return res.status(400).json({ error: 'Saldo insufficiente' });
      }

      const { code } = await createDiscountCode(customerId, 'fixed', amount);
      const newBalance = parseFloat((currentBalance - amount).toFixed(2));
      await setMetafield(customerId, 'balance', newBalance);

      const history = meta.history ? JSON.parse(meta.history.value) : [];
      history.unshift({
        type: 'redeemed',
        amount,
        discountCode: code,
        date: new Date().toISOString(),
        label: `Saldo usato: €${amount.toFixed(2)} → ${code}`,
      });
      await setMetafield(customerId, 'history', history.slice(0, 50));

      return res.json({ ok: true, discountCode: code, newBalance });
    }

    // ── JACKPOT: crea draft order ────────────────────────────────────────────
    if (action === 'jackpot_checkout') {
      const { variantId } = payload;

      // Controlla che il jackpot non sia già stato usato
      const meta = await getCustomerMeta(customerId);
      if (meta.jackpot_used && JSON.parse(meta.jackpot_used.value)) {
        return res.status(400).json({ error: 'Jackpot già utilizzato' });
      }

      const draftOrder = await createJackpotDraftOrder(customerId, variantId);
      await setMetafield(customerId, 'jackpot_used', true);

      const history = meta.history ? JSON.parse(meta.history.value) : [];
      history.unshift({
        type: 'jackpot',
        variantId,
        draftOrderId: draftOrder.id,
        date: new Date().toISOString(),
        label: '🎁 JACKPOT riscattato!',
      });
      await setMetafield(customerId, 'history', history.slice(0, 50));

      return res.json({
        ok: true,
        checkoutUrl: draftOrder.invoice_url,
        draftOrderId: draftOrder.id,
      });
    }

    /* LIST_PRODUCTS — prodotti per il selettore jackpot (usa Admin token) */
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
    console.error('[Filo Game API]', err);
    return res.status(500).json({ error: err.message });
  }
}
