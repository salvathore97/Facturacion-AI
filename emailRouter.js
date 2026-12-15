/**
 * Rutas de Correo Electrónico Multi-Tenant por Empresa (Resend API)
 */
export function registerEmailRoutes(app, { insforgeUrl, insforgeKey, schema }) {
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

  async function sendViaResend({ apiKey, from, replyTo, to, subject, html }) {
    const key = String(apiKey || process.env.RESEND_API_KEY || '').trim();
    if (!key) return { ok: false, error: 'Falta API Key de Resend.' };
    if (!from || !to) return { ok: false, error: 'Falta remitente o destinatario.' };

    const payload = {
      from,
      to: Array.isArray(to) ? to : [String(to).trim()],
      subject,
      html,
    };
    if (replyTo) payload.reply_to = replyTo;

    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { ok: false, error: json?.message || `Resend HTTP ${resp.status}` };
    }
    return { ok: true, id: json?.id || null };
  }

  app.post('/api/email/test', async (req, res) => {
    try {
      const { idempresa, to_email, from_name, from_email, reply_to, api_key } = req.body || {};
      if (!idempresa || !to_email) {
        return res.status(400).json({ ok: false, error: 'Falta idempresa o correo de destino.' });
      }
      let cfg = { from_name, from_email, reply_to, api_key };
      if (!from_email || !api_key) {
        const rows = await dbGet(`empresa_email_config?idempresa=eq.${idempresa}&limit=1`);
        if (rows?.[0]) cfg = { ...rows[0], ...cfg };
      }
      const empRows = await dbGet(`empresas?idempresa=eq.${idempresa}&select=nombre,nombrecorto&limit=1`);
      const empName = empRows?.[0]?.nombrecorto || empRows?.[0]?.nombre || `Empresa #${idempresa}`;
      const senderEmail = cfg.from_email || process.env.RESEND_FROM_EMAIL || 'noreply@salvathore.lat';
      const senderName = cfg.from_name || empName;

      const result = await sendViaResend({
        apiKey: cfg.api_key,
        from: `${senderName} <${senderEmail}>`,
        replyTo: cfg.reply_to || undefined,
        to: to_email,
        subject: `Prueba de Correo — ${empName}`,
        html: `<div style="font-family:sans-serif;padding:20px;"><h2>${empName}</h2><p>Tu configuración de correo electrónico saliente funciona correctamente en <strong>Salvathore Fact OS</strong>.</p></div>`,
      });
      if (!result.ok) return res.status(400).json(result);
      return res.json({ ok: true, id: result.id });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/email/send', async (req, res) => {
    try {
      const { idempresa, to_email, subject, html } = req.body || {};
      if (!idempresa || !to_email || !subject || !html) {
        return res.status(400).json({ ok: false, error: 'Faltan parámetros requeridos.' });
      }
      const rows = await dbGet(`empresa_email_config?idempresa=eq.${idempresa}&limit=1`);
      const cfg = rows?.[0];
      if (!cfg?.activo) {
        return res.json({ ok: true, skipped: true, reason: 'Correo propio no activo para esta empresa.' });
      }
      const empRows = await dbGet(`empresas?idempresa=eq.${idempresa}&select=nombre,nombrecorto&limit=1`);
      const empName = empRows?.[0]?.nombrecorto || empRows?.[0]?.nombre || `Empresa #${idempresa}`;
      const senderEmail = cfg.from_email || process.env.RESEND_FROM_EMAIL || 'noreply@salvathore.lat';
      const senderName = cfg.from_name || empName;

      const result = await sendViaResend({
        apiKey: cfg.api_key,
        from: `${senderName} <${senderEmail}>`,
        replyTo: cfg.reply_to || undefined,
        to: to_email,
        subject,
        html,
      });
      if (!result.ok) return res.status(400).json(result);
      return res.json({ ok: true, id: result.id });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}
