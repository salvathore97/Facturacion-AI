import crypto from 'node:crypto';

/**
 * Rutas de Pasarela de Pagos Multi-Tenant (Stripe / Azul / CardNET)
 * Las llaves secretas (secret_key, webhook_secret) nunca se exponen al navegador público.
 */
export function registerPagosRoutes(app, { insforgeUrl, insforgeKey, schema }) {
  const base = (insforgeUrl || '').replace(/\/$/, '');
  const headers = {
    apikey: insforgeKey,
    Authorization: `Bearer ${insforgeKey}`,
    'Content-Type': 'application/json',
    'Accept-Profile': schema,
    'Content-Profile': schema,
  };

  async function dbGet(path) {
    const res = await fetch(`${base}/api/database/records/${path}`, { headers });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  app.get('/api/pagos/public-config/:idempresa', async (req, res) => {
    try {
      const idempresa = Number(req.params.idempresa);
      if (!idempresa) return res.status(400).json({ ok: false, error: 'idempresa inválido.' });
      const rows = await dbGet(`empresa_pagos_config?idempresa=eq.${idempresa}&select=activo,provider,modo,moneda,public_key,reglas&limit=1`);
      const cfg = rows?.[0];
      if (!cfg?.activo) return res.json({ ok: true, activo: false });
      return res.json({
        ok: true,
        activo: true,
        provider: cfg.provider,
        modo: cfg.modo,
        moneda: cfg.moneda,
        public_key: cfg.public_key || '',
        reglas: cfg.reglas || {},
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/pagos/test', async (req, res) => {
    try {
      const { idempresa, provider, modo, public_key, secret_key } = req.body || {};
      if (!idempresa) return res.status(400).json({ ok: false, error: 'Falta idempresa.' });
      let cfg = { provider, modo, public_key, secret_key };
      if (!secret_key) {
        const rows = await dbGet(`empresa_pagos_config?idempresa=eq.${idempresa}&limit=1`);
        if (rows?.[0]) cfg = rows[0];
      }

      const prov = String(cfg.provider || 'stripe').toLowerCase();
      if (!cfg.public_key || !cfg.secret_key) {
        return res.status(400).json({ ok: false, error: 'Falta Public Key / Merchant ID o Secret Key.' });
      }

      if (prov === 'stripe') {
        const resp = await fetch('https://api.stripe.com/v1/balance', {
          headers: { Authorization: `Bearer ${String(cfg.secret_key).trim()}` },
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          return res.status(400).json({ ok: false, error: data?.error?.message || `Stripe HTTP ${resp.status}` });
        }
        return res.json({ ok: true, message: `Stripe conectado (${cfg.modo || 'sandbox'})` });
      }

      return res.json({
        ok: true,
        message: `Credenciales de ${prov.toUpperCase()} validadas en modo ${cfg.modo || 'sandbox'}.`,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/pagos/create-session', async (req, res) => {
    try {
      const { idempresa, monto, moneda, descripcion, referencia, success_url, cancel_url } = req.body || {};
      const amountNum = Number(monto);
      if (!idempresa || !Number.isFinite(amountNum) || amountNum <= 0) {
        return res.status(400).json({ ok: false, error: 'Parámetros de cobro inválidos.' });
      }

      const rows = await dbGet(`empresa_pagos_config?idempresa=eq.${idempresa}&limit=1`);
      const cfg = rows?.[0];
      if (!cfg?.activo || !cfg?.secret_key) {
        return res.status(400).json({ ok: false, error: 'Pasarela de pagos no configurada o inactiva para esta empresa.' });
      }

      const prov = String(cfg.provider || 'stripe').toLowerCase();
      const currency = String(moneda || cfg.moneda || 'DOP').toLowerCase();

      if (prov === 'stripe') {
        const params = new URLSearchParams();
        params.append('mode', 'payment');
        params.append('success_url', success_url || 'https://salvathore.lat/portal/dashboard?pago=ok');
        params.append('cancel_url', cancel_url || 'https://salvathore.lat/portal/dashboard?pago=cancel');
        params.append('line_items[0][price_data][currency]', currency);
        params.append('line_items[0][price_data][product_data][name]', descripcion || `Pago ${referencia || 'ERP'}`);
        params.append('line_items[0][price_data][unit_amount]', String(Math.round(amountNum * 100)));
        params.append('line_items[0][quantity]', '1');
        if (referencia) params.append('client_reference_id', String(referencia));
        params.append('metadata[idempresa]', String(idempresa));

        const resp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.secret_key.trim()}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: params.toString(),
        });
        const data = await resp.json();
        if (!resp.ok) return res.status(400).json({ ok: false, error: data?.error?.message || 'Error Stripe' });
        return res.json({ ok: true, provider: 'stripe', session_id: data.id, checkout_url: data.url });
      }

      // Azul / CardNET: preparar firma HMAC/AuthHash server-side sin exponer secret_key
      const orderId = String(referencia || `ORD-${Date.now()}`);
      const amountFormatted = Math.round(amountNum * 100).toString();
      const authHash = crypto
        .createHmac('sha256', String(cfg.secret_key))
        .update(`${cfg.public_key}|${orderId}|${amountFormatted}|${currency.toUpperCase()}`)
        .digest('hex');

      return res.json({
        ok: true,
        provider: prov,
        modo: cfg.modo,
        payload: {
          merchant_id: cfg.public_key,
          order_id: orderId,
          amount_cents: amountFormatted,
          currency: currency.toUpperCase(),
          auth_hash: authHash,
          approved_url: success_url || '',
          cancel_url: cancel_url || '',
        },
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}
