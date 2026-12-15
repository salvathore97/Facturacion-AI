/**
 * Auditor Contable, Fiscal y de Trazabilidad (100% Solo Lectura)
 * Detecta discrepancias reales por empresa y genera diagnóstico con Ollama (Auditor Interno).
 */
export async function runCompanyAudit({ dbGet, idempresa, ollamaGenerate, useOllama = true }) {
  const empRows = await dbGet(`empresas?idempresa=eq.${idempresa}&select=nombre,nombrecorto,modulo_activo,modulos_activos&limit=1`);
  const emp = empRows?.[0] || {};
  const empName = emp.nombrecorto || emp.nombre || `Empresa #${idempresa}`;
  const modsRaw = Array.isArray(emp.modulos_activos)
    ? emp.modulos_activos.join(',').toLowerCase()
    : String(emp.modulos_activos || '').toLowerCase();
  const hasAcademia = String(emp.modulo_activo || '').toLowerCase().includes('academia') || modsRaw.includes('academia');

  const since24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

  const queries = [
    dbGet(`facturascli?idempresa=eq.${idempresa}&select=idfactura,codigo,total,neto,pagada&order=idfactura.desc&limit=300`),
    dbGet(`asientos?idempresa=eq.${idempresa}&select=idasiento,documento,codsubcuenta,debe,haber&limit=5000`),
    dbGet(`productos?idempresa=eq.${idempresa}&es_servicio=eq.false&stockfis=lt.0&select=referencia,descripcion,stockfis&limit=20`),
    dbGet(`audit_log?idempresa=eq.${idempresa}&fecha=gte.${since24h}&select=accion&limit=200`),
  ];

  if (hasAcademia) {
    queries.push(
      dbGet(`academia_inscripciones?idempresa=eq.${idempresa}&estado=neq.cancelado&select=monto_pagado&limit=2000`),
      dbGet(`audit_log?idempresa=eq.${idempresa}&modulo=eq.ACADEMIA&accion=eq.COBRO_MATRICULA&select=detalle&limit=2000`)
    );
  }

  const results = await Promise.all(queries);
  const [facs, asientos, negStock, recentAudit] = results;

  const discrepancies = [];

  // 1. Libro Diario: asientos descuadrados (Debe != Haber por documento)
  const byDoc = new Map();
  for (const a of asientos) {
    const doc = a.documento || `ASIENTO-${a.idasiento}`;
    const cur = byDoc.get(doc) || { d: 0, h: 0 };
    cur.d += Number(a.debe || 0);
    cur.h += Number(a.haber || 0);
    byDoc.set(doc, cur);
  }
  const unbalancedDocs = [];
  for (const [doc, { d, h }] of byDoc.entries()) {
    if (Math.abs(d - h) > 0.05) {
      unbalancedDocs.push(`${doc} (Δ ${(d - h).toFixed(2)})`);
    }
  }
  if (unbalancedDocs.length > 0) {
    discrepancies.push(`Asientos descuadrados (Debe ≠ Haber): ${unbalancedDocs.slice(0, 5).join(', ')}`);
  }

  // 2. Facturas vs Líneas (últimas 150 facturas)
  if (facs.length > 0) {
    const ids = facs.slice(0, 150).map(f => f.idfactura).join(',');
    const lineas = await dbGet(`lineasfacturascli?idfactura=in.(${ids})&select=idfactura,pvptotal,iva&limit=4000`);
    const lineSumByFac = new Map();
    for (const l of lineas) {
      const pv = Number(l.pvptotal || 0);
      const iva = Number(l.iva || 0);
      const cur = lineSumByFac.get(l.idfactura) || { neto: 0, total: 0 };
      cur.neto += pv;
      cur.total += pv * (1 + iva / 100);
      lineSumByFac.set(l.idfactura, cur);
    }
    const badFacs = [];
    for (const f of facs.slice(0, 150)) {
      const ls = lineSumByFac.get(f.idfactura);
      if (!ls) continue;
      const ft = Number(f.total || 0);
      const fn = Number(f.neto || 0);
      if (Math.abs(ls.total - ft) > 1.5 && Math.abs(ls.neto - ft) > 1.5 && Math.abs(ls.neto - fn) > 1.5) {
        badFacs.push(`${f.codigo} (Fac ${ft.toFixed(2)} vs Lín ${ls.total.toFixed(2)})`);
      }
    }
    if (badFacs.length > 0) {
      discrepancies.push(`Facturas que no cuadran con sus líneas: ${badFacs.slice(0, 4).join(', ')}`);
    }
  }

  // 3. Ventas pagadas (facturascli) vs Contabilidad FAC-* en 110505+111005 (solo si hay asientos de facturas)
  const facAsientos = asientos.filter(a => String(a.documento || '').startsWith('FAC-') && ['110505', '111005'].includes(String(a.codsubcuenta || '')));
  if (facAsientos.length > 0 && facs.length < 300) {
    const sumFacPagadas = facs.filter(f => f.pagada).reduce((s, f) => s + Number(f.total || 0), 0);
    const sumContabFac = facAsientos.reduce((s, a) => s + Number(a.debe || 0) - Number(a.haber || 0), 0);
    if (Math.abs(sumFacPagadas - sumContabFac) > 1.0) {
      discrepancies.push(`Ventas pagadas vs Contabilidad (110505+111005): Facturas RD$ ${sumFacPagadas.toFixed(2)} vs Asientos RD$ ${sumContabFac.toFixed(2)} (dif. RD$ ${(sumFacPagadas - sumContabFac).toFixed(2)})`);
    }
  }

  // 4. Módulo Academia: inscripciones vs audit_log vs asientos
  if (hasAcademia) {
    const inscRows = results[4] || [];
    const logRows = results[5] || [];
    const sumInsc = inscRows.reduce((s, r) => s + Number(r.monto_pagado || 0), 0);
    const sumLogs = logRows.reduce((s, l) => {
      const d = l.detalle || {};
      return s + Number(d.monto || d.monto_abonado || d.importe || d.total || 0);
    }, 0);
    const acadAsientos = asientos.filter(a => {
      const doc = String(a.documento || '');
      const sub = String(a.codsubcuenta || '');
      return (doc.startsWith('MAT-') || doc.startsWith('REC-MAT-')) && (sub.startsWith('1010') || sub.startsWith('1020'));
    });
    const sumAcadContab = acadAsientos.reduce((s, a) => s + Number(a.debe || 0) - Number(a.haber || 0), 0);

    if (Math.abs(sumInsc - sumLogs) > 1.0 || Math.abs(sumInsc - sumAcadContab) > 1.0) {
      discrepancies.push(
        `Academia desalineada: Inscripciones RD$ ${sumInsc.toFixed(2)} | Cobros Log RD$ ${sumLogs.toFixed(2)} | Contabilidad RD$ ${sumAcadContab.toFixed(2)}`
      );
    }
  }

  // 5. Stock negativo
  if (negStock.length > 0) {
    discrepancies.push(`Productos con stock negativo (${negStock.length}): ${negStock.slice(0, 3).map(p => `${p.descripcion || p.referencia} (${p.stockfis})`).join(', ')}`);
  }

  // 6. Seguridad: pico de anulaciones/eliminaciones últimas 24h
  const critActions = recentAudit.filter(a => /ANUL|ELIMINAR|QUITAR/i.test(String(a.accion || '')));
  if (critActions.length >= 6) {
    discrepancies.push(`Alerta operativa: ${critActions.length} anulaciones/eliminaciones registradas en las últimas 24h`);
  }

  let aiDiagnosis = '';
  if (useOllama && discrepancies.length > 0 && typeof ollamaGenerate === 'function') {
    try {
      const system = 'Eres un Auditor Interno Contable y ERP experto (República Dominicana). Solo analizas datos de lectura, nunca inventes cifras. Explica en máximo 3 líneas en español dónde está la causa probable de cada discrepancia y qué revisar.';
      const prompt = `Empresa: "${empName}". Discrepancias detectadas:\n- ${discrepancies.join('\n- ')}`;
      aiDiagnosis = (await ollamaGenerate(prompt, { system, temperature: 0.1 })).trim();
    } catch {
      aiDiagnosis = '';
    }
  }

  return { empName, discrepancies, aiDiagnosis, hasIssues: discrepancies.length > 0 };
}
