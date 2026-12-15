import crypto from 'node:crypto';

/**
 * Endpoints públicos autenticados por API Key por empresa (para Salvathore Go / integraciones externas).
 * Las llaves se validan comparando su hash SHA-256 contra salvathorefactos.empresa_api_keys.
 */
export function registerApiKeyRoutes(app, { insforgeUrl, insforgeKey, schema }) {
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

  async function authenticateApiKey(req) {
    const raw = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const token = String(raw || '').trim();
    if (!token || !token.startsWith('sg_')) return null;

    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const rows = await dbGet(`empresa_api_keys?key_hash=eq.${hash}&activo=eq.true&select=*&limit=1`);
    const keyRow = rows?.[0];
    if (!keyRow) return null;

    // Actualizar ultimo_uso en background
    fetch(`${base}/api/database/records/empresa_api_keys?id=eq.${keyRow.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ ultimo_uso: new Date().toISOString() }),
    }).catch(() => {});

    return keyRow;
  }

  app.get('/api/v1/public/catalogo', async (req, res) => {
    try {
      const keyRow = await authenticateApiKey(req);
      if (!keyRow) {
        return res.status(401).json({ ok: false, error: 'API Key inválida o revocada.' });
      }
      const idempresa = keyRow.idempresa;
      const limit = Math.min(500, Math.max(1, Number(req.query.limit || 200)));
      const q = String(req.query.q || '').trim();

      let prodPath = `productos?idempresa=eq.${idempresa}&sevende=eq.true&bloqueado=eq.false&select=idproducto,referencia,descripcion,precio,stockfis,codfamilia,imagen,es_servicio,codimpuesto&order=descripcion.asc&limit=${limit}`;
      if (q) {
        const safe = encodeURIComponent(q.replace(/[(),]/g, ''));
        prodPath += `&or=(descripcion.ilike.*${safe}*,referencia.ilike.*${safe}*)`;
      }

      const [empRows, productos] = await Promise.all([
        dbGet(`empresas?idempresa=eq.${idempresa}&select=idempresa,nombre,nombrecorto,modulo_activo,telefono1,direccion&limit=1`),
        dbGet(prodPath),
      ]);

      return res.json({
        ok: true,
        empresa: empRows?.[0] || { idempresa },
        total: productos.length,
        productos,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}
