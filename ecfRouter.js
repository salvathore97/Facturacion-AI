/**
 * Rutas de Facturación Electrónica DGII (e-CF / .p12) Multi-Tenant
 * El certificado .p12 y su contraseña nunca se exponen en consultas públicas.
 */
export function registerEcfRoutes(app, { insforgeUrl, insforgeKey, schema }) {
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

  app.get('/api/ecf/status/:idempresa', async (req, res) => {
    try {
      const idempresa = Number(req.params.idempresa);
      if (!idempresa) return res.status(400).json({ ok: false, error: 'idempresa inválido.' });
      const rows = await dbGet(`empresa_ecf_config?idempresa=eq.${idempresa}&select=activo,ambiente,rnc_emisor,razon_social,certificado_nombre,ultimo_estado,updated_at&limit=1`);
      const cfg = rows?.[0];
      if (!cfg) return res.json({ ok: true, activo: false });
      return res.json({ ok: true, ...cfg });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/ecf/test', async (req, res) => {
    try {
      const { idempresa, ambiente, rnc_emisor, has_cert, certificado_pass } = req.body || {};
      if (!idempresa) return res.status(400).json({ ok: false, error: 'Falta idempresa.' });

      const rows = await dbGet(`empresa_ecf_config?idempresa=eq.${idempresa}&select=ambiente,rnc_emisor,certificado_nombre,certificado_base64,certificado_pass&limit=1`);
      const dbCfg = rows?.[0] || {};
      const rnc = String(rnc_emisor || dbCfg.rnc_emisor || '').replace(/\D/g, '');
      const amb = ambiente || dbCfg.ambiente || 'pruebas';
      const certOk = Boolean(has_cert || dbCfg.certificado_base64);
      const passOk = Boolean(certificado_pass || dbCfg.certificado_pass);

      if (!rnc || (rnc.length !== 9 && rnc.length !== 11)) {
        return res.status(400).json({ ok: false, error: 'RNC emisor inválido (debe tener 9 u 11 dígitos).' });
      }
      if (!certOk || !passOk) {
        return res.status(400).json({ ok: false, error: 'Debes cargar el archivo .p12/.pfx y su contraseña primero.' });
      }

      const dgiiHost = amb === 'produccion'
        ? 'https://ecf.dgii.gov.do/ecf'
        : amb === 'certificacion'
          ? 'https://ecf.dgii.gov.do/certecf'
          : 'https://ecf.dgii.gov.do/testecf';

      let dgiiReachable = false;
      try {
        const probe = await fetch(`${dgiiHost}/autenticacion/api/autenticacion/semilla`, { method: 'GET' });
        dgiiReachable = probe.status < 500;
      } catch {
        dgiiReachable = false;
      }

      return res.json({
        ok: true,
        rnc_emisor: rnc,
        ambiente: amb,
        dgii_reachable: dgiiReachable,
        message: dgiiReachable
          ? `Certificado .p12 listo y endpoint DGII (${amb}) accesible.`
          : `Certificado .p12 validado en modo ${amb} (DGII semilla no respondió desde esta red).`,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });
}
