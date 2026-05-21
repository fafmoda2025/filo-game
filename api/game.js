// api/game.js — Vercel Serverless Function

const STORE         = process.env.SHOPIFY_STORE_DOMAIN;
const CLIENT_ID     = process.env.SHOPIFY_CLIENT_ID;
const CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET;
const SECRET        = process.env.GAME_SECRET;
const API_VER       = '2024-01';
const BASE          = `https://${STORE}/admin/api/${API_VER}`;

// ── GESTIONE AUTOMATICA TOKEN (OAUTH CLIENTI) ────────────────────────────────
let currentAccessToken = null;
let tokenExpiresAt = 0;

async function getShopifyToken() {
  // Usa il token in memoria se è ancora valido (con un margine di 5 minuti)
  if (currentAccessToken && Date.now() < tokenExpiresAt - 300000) {
    return currentAccessToken;
  }

  const tokenUrl = `https://${STORE}/admin/oauth/access_token`;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET
  });

  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Impossibile generare il token OAuth: ${res.status} ${text}`);
  }

  const data = await res.json();
  currentAccessToken = data.access_token;
  tokenExpiresAt = Date.now() + (data.expires_in * 1000);
  
  return currentAccessToken;
}

// ── HELPERS ──────────────────────────────────────────────────────────────────

async function shopifyFetch(path, method = 'GET', body = null) {
  const token = await getShopifyToken();
  const opts = {
    method,
    headers: {
      'X-Shopify-Access-Token': token,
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

async function getCustomerMeta(customerId) {
  const data = await shopifyFetch(
    `/customers/${customerId}/metafields.json?namespace=filo_game`
  );
  const mf = {};
  for (const m of data.metafields) mf[m.key] = m;
  return mf;
}

async function setMetafield(customerId, key, value, type = 'json') {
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

async function createDiscountCode(customerId, type, amount) {
  const code = `FILO-${customerId}-${Date.now()}`;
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

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Game-Secret');
}

// ── MAIN HANDLER ─────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (req.headers['x-game-secret'] !== SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { action, customerId, payload } = req.body;

  if (!customerId) return res.status(400).json({ error: 'customerId required' });

  try {
    if (action === 'get_wallet') {
      const meta = await getCustomerMeta(customerId);
      return res.json({
        balance: meta.balance ? parseFloat(JSON.parse(meta.balance.value)) : 0,
        history: meta.history ? JSON.parse(meta.history.value) : [],
        jackpot_used: meta.jackpot_used ? JSON.parse(meta.jackpot_used.value) : false,
      });
    }

    if (action === 'record_crash') {
      const { betAmount } = payload;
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
      await setMetafield(customerId, 'history', history.slice(0, 50));

      return res.json({ ok: true, newBalance });
    }

    if (action === 'record_win') {
      const { prizeType, betAmount } = payload;
      const meta = await getCustomerMeta(customerId);
      const history = meta.history ? JSON.parse(meta.history.value) : [];
      let discountCode = null;
      let label = '';

      if (prizeType === 'discount_20') {
        const { code } = await createDiscountCode(customerId, 'percentage_20', 20);
        discountCode = code;
        label = 'Sconto 20% — codice generato';
      } else if (prizeType === 'shipping') {
        const { code } = await createDiscountCode(customerId, 'shipping', 0);
        discountCode = code;
        label = 'Spedizione gratuita — codice generato';
      } else if (prizeType === 'shipping_discount_20') {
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

    if (action === 'apply_balance') {
      const { amount } = payload;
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

    if (action === 'jackpot_checkout') {
      const { variantId } = payload;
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

    /* LIST_PRODUCTS — corretto a shopifyFetch */
    if (action === 'list_products') {
      const data = await shopifyFetch('/products.json?status=active&limit=250&fields=id,title,image,variants');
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
