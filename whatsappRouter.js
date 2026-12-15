/**
 * Rutas de WhatsApp Business Multi-Tenant (Evolution API & Meta Cloud API)
 */
export function registerWhatsAppRoutes(app, { insforgeUrl, insforgeKey, schema }) {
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

  function normalizePhone(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 10 && /^(809|829|849)/.test(digits)) {
      return `1${digits}`;
    }
    return digits;
  }

  async function sendViaProvider(cfg, rawPhone, message) {
    const number = normalizePhone(rawPhone);
    if (!number || number.length < 10) {
      return { ok: false, error: 'Número de WhatsApp inválido (incluye código de país o 10 dígitos RD).' };
    }
    const provider = String(cfg.provider || 'evolution').toLowerCase();
    const token = String(cfg.api_token || '').trim();
    if (!token) return { ok: false, error: 'Falta el Token / API Key de WhatsApp.' };

    if (provider === 'meta') {
      const phoneId = String(cfg.phone_number_id || '').trim();
      if (!phoneId) return { ok: false, error: 'Falta Phone Number ID de Meta Cloud API.' };
      const resp = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(phoneId)}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: number,
          type: 'text',
          text: { body: message },
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return { ok: false, error: json?.error?.message || `Meta API HTTP ${resp.status}` };
      }
      return { ok: true, id: json?.messages?.[0]?.id || null };
    }

    // Evolution API
    const apiUrl = String(cfg.api_url || '').replace(/\/$/, '');
    const instance = String(cfg.instance_name || '').trim();
    if (!apiUrl || !instance) {
      return { ok: false, error: 'Falta URL de Evolution API o nombre de instancia.' };
    }
    const resp = await fetch(`${apiUrl}/message/sendText/${encodeURIComponent(instance)}`, {
      method: 'POST',
      headers: {
        apikey: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ number, text: message }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, error: json?.message || json?.error || `Evolution API HTTP ${resp.status}` };
    }
    return { ok: true, id: json?.key?.id || null };
  }

  app.post('/api/whatsapp/test', async (req, res) => {
    try {
      const { idempresa, telefono, provider, api_url, instance_name, phone_number_id, api_token } = req.body || {};
      if (!idempresa || !telefono) {
        return res.status(400).json({ ok: false, error: 'Falta idempresa o teléfono de prueba.' });
      }
      let cfg = { provider, api_url, instance_name, phone_number_id, api_token };
      if (!api_token) {
        const rows = await dbGet(`empresa_whatsapp_config?idempresa=eq.${idempresa}&limit=1`);
        if (rows?.[0]) cfg = rows[0];
      }
      const empRows = await dbGet(`empresas?idempresa=eq.${idempresa}&select=nombre,nombrecorto&limit=1`);
      const empName = empRows?.[0]?.nombrecorto || empRows?.[0]?.nombre || `Empresa #${idempresa}`;
      const msg = `✅ *${empName}* — Mensaje de prueba desde Salvathore Fact OS. Tu canal de WhatsApp está conectado correctamente.`;
      const result = await sendViaProvider(cfg, telefono, msg);
      if (!result.ok) return res.status(400).json(result);
      return res.json({ ok: true, message_id: result.id });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/whatsapp/send', async (req, res) => {
    try {
      const { idempresa, evento, telefono, mensaje } = req.body || {};
      if (!idempresa || !telefono || !mensaje) {
        return res.status(400).json({ ok: false, error: 'Faltan parámetros requeridos (idempresa, telefono, mensaje).' });
      }
      const rows = await dbGet(`empresa_whatsapp_config?idempresa=eq.${idempresa}&limit=1`);
      const cfg = rows?.[0];
      if (!cfg?.activo) {
        return res.json({ ok: true, skipped: true, reason: 'WhatsApp no activo para esta empresa.' });
      }
      if (evento && cfg.reglas?.[evento] === false) {
        return res.json({ ok: true, skipped: true, reason: `Regla ${evento} desactivada.` });
      }
      const result = await sendViaProvider(cfg, telefono, mensaje);
      if (!result.ok) return res.status(400).json(result);
      return res.json({ ok: true, message_id: result.id });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}
