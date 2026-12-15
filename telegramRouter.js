import { runCompanyAudit } from './telegramAuditor.js';

/**
 * Rutas, Comandos Interactivos (Solo Lectura), Botones Flotantes, Auditor Proactivo y Cron Telegram
 */
export function registerTelegramRoutes(app, { insforgeUrl, insforgeKey, schema, ollamaGenerate }) {
  const base = (insforgeUrl || '').replace(/\/$/, '');
  const headers = {
    apikey: insforgeKey,
    Authorization: `Bearer ${insforgeKey}`,
    'Content-Type': 'application/json',
    'Accept-Profile': schema,
    'Content-Profile': schema,
  };

  let cachedBot = { token: '', username: 'SalvaFactOsbot', ts: 0 };
  const recentChats = new Map(); // chat_id -> { chat_id, label, text, ts }
  const selectedCompanyByChat = new Map(); // chat_id -> idempresa
  const sentAlertsCache = new Set(); // evita repetir alertas el mismo día
  let lastUpdateOffset = 0;
  let pollerStarted = false;

  const fmt = (n) => Number(n || 0).toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const getRdNow = () => new Date(Date.now() - 4 * 3600 * 1000);

  async function dbGet(path) {
    const res = await fetch(`${base}/api/database/records/${path}`, { headers });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  async function dbUpsert(table, payload, onConflict = 'idempresa') {
    const res = await fetch(`${base}/api/database/records/${table}?on_conflict=${onConflict}`, {
      method: 'POST',
      headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(payload),
    });
    return res.ok;
  }

  async function getMasterBot() {
    if (cachedBot.token && Date.now() - cachedBot.ts < 60_000) return cachedBot;
    let token = process.env.TELEGRAM_BOT_TOKEN || '';
    if (!token) {
      const rows = await dbGet(`notificaciones_config?tipo=eq.global_alerts&select=config&limit=1`);
      token = rows?.[0]?.config?.telegram_bot_token || '';
    }
    let username = cachedBot.username || 'SalvaFactOsbot';
    if (token && (!cachedBot.token || cachedBot.token !== token)) {
      try {
        const me = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/getMe`).then(r => r.json());
        if (me?.ok && me.result?.username) username = me.result.username;
      } catch {}
    }
    cachedBot = { token, username, ts: Date.now() };
    return cachedBot;
  }

  async function tgCall(token, method, body) {
    const resp = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return resp.json();
  }

  async function sendTelegramMessage(token, chatId, text, replyMarkup = undefined) {
    const payload = {
      chat_id: String(chatId).trim(),
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return tgCall(token, 'sendMessage', payload);
  }

  function getRecipientChatIds(cfg) {
    const ids = new Set();
    if (Array.isArray(cfg?.destinatarios)) {
      for (const d of cfg.destinatarios) {
        const cid = typeof d === 'string' ? d.trim() : String(d?.chat_id || '').trim();
        if (cid) ids.add(cid);
      }
    }
    if (cfg?.chat_id && String(cfg.chat_id).trim()) ids.add(String(cfg.chat_id).trim());
    return Array.from(ids);
  }

  async function sendToAllRecipients(token, chatIds, text, replyMarkup = undefined) {
    const results = await Promise.all(chatIds.map(cid => sendTelegramMessage(token, cid, text, replyMarkup)));
    const firstOk = results.find(r => r?.ok);
    const firstErr = results.find(r => !r?.ok);
    return {
      ok: Boolean(firstOk),
      sentCount: results.filter(r => r?.ok).length,
      totalCount: chatIds.length,
      error: firstOk ? null : (firstErr?.description || 'Telegram rechazó el envío.'),
    };
  }

  function buildFloatingMenu(hasMultipleCompanies = false) {
    const inline_keyboard = [
      [
        { text: '📊 Hoy', callback_data: 'cmd:hoy' },
        { text: '💵 Caja', callback_data: 'cmd:caja' },
        { text: '🧾 CxC', callback_data: 'cmd:cxc' },
      ],
      [
        { text: '📦 Stock', callback_data: 'cmd:stock' },
        { text: '🏛️ NCF', callback_data: 'cmd:ncf' },
        { text: '🔍 Auditoría', callback_data: 'cmd:auditoria' },
      ],
      [
        { text: '✂️ Comisiones', callback_data: 'cmd:comisiones' },
      ],
    ];
    if (hasMultipleCompanies) {
      inline_keyboard.push([{ text: '🏢 Cambiar Empresa', callback_data: 'cmd:empresas' }]);
    }
    return { inline_keyboard };
  }

  async function getAuthorizedCompaniesForChat(chatId) {
    const cid = String(chatId);
    const configs = await dbGet(`empresa_telegram_config?activo=eq.true&select=*&limit=200`);
    const matching = configs.filter(c => getRecipientChatIds(c).includes(cid));
    if (matching.length === 0) return [];
    const empIds = matching.map(c => c.idempresa).join(',');
    const emps = await dbGet(`empresas?idempresa=in.(${empIds})&select=idempresa,nombre,nombrecorto&limit=200`);
    const empMap = new Map(emps.map(e => [e.idempresa, e.nombrecorto || e.nombre]));
    return matching.map(c => ({ ...c, empresaNombre: empMap.get(c.idempresa) || `Empresa #${c.idempresa}` }));
  }

  async function buildDailySummaryText(idempresa, useOllama = true) {
    const nowRD = getRdNow();
    const today = nowRD.toISOString().split('T')[0];
    const monthStart = `${today.slice(0, 7)}-01`;

    const empRows = await dbGet(`empresas?idempresa=eq.${idempresa}&select=nombre,nombrecorto,modulo_activo,modulos_activos&limit=1`);
    const emp = empRows?.[0] || {};
    const empName = emp.nombrecorto || emp.nombre || `Empresa #${idempresa}`;
    const modsRaw = Array.isArray(emp.modulos_activos)
      ? emp.modulos_activos.join(',').toLowerCase()
      : String(emp.modulos_activos || '').toLowerCase();
    const hasAcademia = String(emp.modulo_activo || '').toLowerCase().includes('academia') || modsRaw.includes('academia');

    const queries = [
      dbGet(`facturascli?idempresa=eq.${idempresa}&fecha=eq.${today}&select=total,pagada,tipo_comprobante&limit=500`),
      dbGet(`facturascli?idempresa=eq.${idempresa}&fecha=gte.${monthStart}&select=total&limit=2000`),
      dbGet(`facturascli?idempresa=eq.${idempresa}&or=(pagada.is.false,pagada.is.null)&select=total&limit=1000`),
      dbGet(`gastos?idempresa=eq.${idempresa}&fecha=eq.${today}&select=total,concepto&limit=200`),
      dbGet(`productos?idempresa=eq.${idempresa}&es_servicio=eq.false&stockfis=lte.5&select=referencia,descripcion,stockfis&limit=10`),
      dbGet(`facturasprov?idempresa=eq.${idempresa}&or=(pagada.is.false,pagada.is.null)&select=total&limit=1000`),
    ];
    if (hasAcademia) {
      queries.push(
        dbGet(`audit_log?idempresa=eq.${idempresa}&modulo=eq.ACADEMIA&accion=eq.COBRO_MATRICULA&fecha=gte.${today}T00:00:00&select=detalle&limit=200`),
        dbGet(`audit_log?idempresa=eq.${idempresa}&modulo=eq.ACADEMIA&accion=eq.COBRO_MATRICULA&fecha=gte.${monthStart}T00:00:00&select=detalle&limit=1000`),
        dbGet(`academia_inscripciones?idempresa=eq.${idempresa}&estado=neq.cancelado&select=precio_acordado,monto_pagado&limit=1000`)
      );
    }

    const results = await Promise.all(queries);
    const [facRows, facMonthRows, cxcRows, gastoRows, lowStockRows, cxpRows] = results;
    const acadHoyRows = hasAcademia ? (results[6] || []) : [];
    const acadMesRows = hasAcademia ? (results[7] || []) : [];
    const inscRows = hasAcademia ? (results[8] || []) : [];

    const sumAcadLogs = (arr) => arr.reduce((s, a) => {
      const d = a.detalle || {};
      return s + Number(d.monto || d.monto_abonado || d.importe || d.total || 0);
    }, 0);

    const totalVentas = facRows.reduce((s, f) => s + Number(f.total || 0), 0);
    const cantFacturas = facRows.length;
    const totalMes = facMonthRows.reduce((s, f) => s + Number(f.total || 0), 0);
    const totalCxCFacturas = cxcRows.reduce((s, f) => s + Number(f.total || 0), 0);
    const totalCxPProveedores = (cxpRows || []).reduce((s, f) => s + Number(f.total || 0), 0);
    const totalGastos = gastoRows.reduce((s, g) => s + Number(g.total || 0), 0);

    const totalAcademiaHoy = sumAcadLogs(acadHoyRows);
    const totalAcademiaMes = sumAcadLogs(acadMesRows);
    let acadPendiente = 0;
    let acadPendienteCount = 0;
    for (const i of inscRows) {
      const saldo = Math.max(0, Number(i.precio_acordado || 0) - Number(i.monto_pagado || 0));
      if (saldo > 0.01) {
        acadPendiente += saldo;
        acadPendienteCount++;
      }
    }

    const netoDia = totalVentas + totalAcademiaHoy - totalGastos;
    const lowStockPreview = lowStockRows.slice(0, 3).map(p => `${p.descripcion || p.referencia} (${p.stockfis ?? 0})`).join(', ');

    let aiInsight = '';
    if (useOllama && typeof ollamaGenerate === 'function') {
      try {
        const acadTxt = hasAcademia
          ? `, Academia hoy RD$ ${totalAcademiaHoy.toFixed(2)}, Academia mes RD$ ${totalAcademiaMes.toFixed(2)}, Cobros pendientes Academia RD$ ${acadPendiente.toFixed(2)} (${acadPendienteCount} alumnos)`
          : '';
        const prompt = `Eres el auditor interno de "${empName}". Redacta en español un comentario ejecutivo breve y preciso (máximo 2 oraciones, sin markdown). Datos reales (${today}): Ventas hoy RD$ ${totalVentas.toFixed(2)} (${cantFacturas} docs), Gastos hoy RD$ ${totalGastos.toFixed(2)}, Ventas del mes RD$ ${totalMes.toFixed(2)}, Cuentas por cobrar facturas RD$ ${totalCxCFacturas.toFixed(2)} (${cxcRows.length} docs)${acadTxt}, Productos con stock bajo: ${lowStockRows.length}. Si hoy no hubo ventas ni gastos, indícalo sin decir que hubo pérdida.`;
        aiInsight = (await ollamaGenerate(prompt, { temperature: 0.2 })).trim();
      } catch {
        aiInsight = '';
      }
    }

    const lines = [
      `📊 <b>${empName} — Resumen Diario (${today})</b>`,
      ``,
      `💰 <b>Ventas Hoy:</b> RD$ ${fmt(totalVentas)} (${cantFacturas} doc.)`,
      `💸 <b>Gastos Hoy:</b> RD$ ${fmt(totalGastos)}`,
      `📈 <b>Balance Neto Hoy:</b> RD$ ${fmt(netoDia)}`,
      `🗓️ <b>Ventas del Mes:</b> RD$ ${fmt(totalMes)}`,
      `🧾 <b>Cuentas por Cobrar (Facturas):</b> RD$ ${fmt(totalCxCFacturas)} (${cxcRows.length} ptes.)`,
      ...(totalCxPProveedores > 0 ? [`🏦 <b>Cuentas por Pagar (Prov.):</b> RD$ ${fmt(totalCxPProveedores)} (${cxpRows.length} ptes.)`] : []),
    ];
    if (hasAcademia) {
      lines.push(
        ``,
        `🎓 <b>Módulo Academia:</b>`,
        `  • Cobrado Hoy: RD$ ${fmt(totalAcademiaHoy)} | Mes: RD$ ${fmt(totalAcademiaMes)}`,
        `  • Cobro Pendiente (Alumnos): RD$ ${fmt(acadPendiente)} (${acadPendienteCount} ptes.)`
      );
    }
    lines.push(``, `📦 <b>Stock bajo (≤5):</b> ${lowStockRows.length} producto(s)${lowStockPreview ? ` — <i>${lowStockPreview.replace(/[<>]/g, '')}</i>` : ''}`);
    if (aiInsight) lines.push(``, `💼 <i>Auditor Interno:</i> ${aiInsight.replace(/[<>]/g, '')}`);
    return { text: lines.join('\n'), usedOllama: Boolean(aiInsight) };
  }

  async function buildCajaReport(idempresa, empName) {
    const turnos = await dbGet(`caja_turnos?idempresa=eq.${idempresa}&estado=eq.ABIERTO&select=id,cajero,nombre_caja,fecha_apertura,monto_apertura&limit=10`);
    if (turnos.length === 0) return `💵 <b>${empName} — Caja</b>\n\nNo hay turnos de caja abiertos en este momento.`;
    const lines = [`💵 <b>${empName} — Turnos de Caja Abiertos (${turnos.length})</b>`, ``];
    for (const t of turnos) {
      lines.push(`• <b>${t.nombre_caja || `Caja #${t.id}`}</b> · Cajero: ${t.cajero || 'N/A'}\n  Apertura: RD$ ${fmt(t.monto_apertura)} (${String(t.fecha_apertura || '').slice(0, 16).replace('T', ' ')})`);
    }
    return lines.join('\n');
  }

  async function buildCxcReport(idempresa, empName) {
    const [facPtes, inscPtes] = await Promise.all([
      dbGet(`facturascli?idempresa=eq.${idempresa}&or=(pagada.is.false,pagada.is.null)&select=codigo,nombrecliente,total,fecha&order=fecha.asc&limit=10`),
      dbGet(`academia_inscripciones?idempresa=eq.${idempresa}&estado=neq.cancelado&select=idestudiante,precio_acordado,monto_pagado&limit=500`),
    ]);
    const totalFac = facPtes.reduce((s, f) => s + Number(f.total || 0), 0);
    let acadSaldo = 0;
    let acadCnt = 0;
    for (const i of inscPtes) {
      const s = Math.max(0, Number(i.precio_acordado || 0) - Number(i.monto_pagado || 0));
      if (s > 0.01) { acadSaldo += s; acadCnt++; }
    }
    const lines = [
      `🧾 <b>${empName} — Cuentas por Cobrar</b>`,
      ``,
      `• <b>Facturas Pendientes:</b> RD$ ${fmt(totalFac)} (${facPtes.length} doc.)`,
      ...(facPtes.slice(0, 5).map(f => `  - ${f.codigo} · ${f.nombrecliente || 'Cliente'}: RD$ ${fmt(f.total)}`)),
      `• <b>Academia Pendiente:</b> RD$ ${fmt(acadSaldo)} (${acadCnt} inscripciones)`,
    ];
    return lines.join('\n');
  }

  async function buildStockReport(idempresa, empName, query = '') {
    const cleanQ = String(query || '').trim();
    let prods = [];
    if (cleanQ) {
      prods = await dbGet(`productos?idempresa=eq.${idempresa}&or=(descripcion.ilike.*${encodeURIComponent(cleanQ)}*,referencia.ilike.*${encodeURIComponent(cleanQ)}*)&select=referencia,descripcion,stockfis,precio&limit=10`);
    } else {
      prods = await dbGet(`productos?idempresa=eq.${idempresa}&es_servicio=eq.false&stockfis=lte.5&select=referencia,descripcion,stockfis,precio&order=stockfis.asc&limit=10`);
    }
    if (prods.length === 0) {
      return cleanQ ? `📦 <b>${empName} — Stock</b>\n\nNo se encontraron productos con "${cleanQ}".` : `📦 <b>${empName} — Stock</b>\n\nTodo el inventario físico está por encima de 5 unidades.`;
    }
    const title = cleanQ ? `📦 <b>${empName} — Búsqueda "${cleanQ}"</b>` : `📦 <b>${empName} — Productos Bajo Stock (≤5)</b>`;
    return [title, ``, ...prods.map(p => `• <b>${p.descripcion || p.referencia}</b>: ${p.stockfis ?? 0} und. (RD$ ${fmt(p.precio)})`)].join('\n');
  }

  async function buildNcfReport(idempresa, empName) {
    const secs = await dbGet(`ncf_secuencias?id_empresa=eq.${idempresa}&activo=eq.true&select=prefijo,tipo_comprobante,numero_actual,numero_final,fecha_vencimiento&order=prefijo.asc&limit=20`);
    if (secs.length === 0) return `🏛️ <b>${empName} — NCF</b>\n\nNo hay secuencias NCF activas registradas.`;
    const now = Date.now();
    const lines = [`🏛️ <b>${empName} — Comprobantes NCF Activos</b>`, ``];
    for (const s of secs) {
      const disp = Math.max(0, Number(s.numero_final || 0) - Number(s.numero_actual || 0));
      const days = s.fecha_vencimiento ? Math.ceil((new Date(s.fecha_vencimiento).getTime() - now) / 86400000) : null;
      lines.push(`• <b>${s.prefijo}</b>: ${disp} disponibles${days !== null ? ` (vence en ${days}d)` : ''}`);
    }
    return lines.join('\n');
  }

  async function buildAuditReport(idempresa) {
    const res = await runCompanyAudit({ dbGet, idempresa, ollamaGenerate, useOllama: true });
    if (!res.hasIssues) {
      return `🔍 <b>Auditoría ${res.empName}</b>\n\n✅ <b>Todo cuadrado:</b> Sin discrepancias contables, de facturación, academia ni inventario negativo.`;
    }
    const lines = [
      `🚨 <b>Auditoría ${res.empName} — Discrepancias Detectadas (${res.discrepancies.length})</b>`,
      ``,
      ...res.discrepancies.map(d => `• ${d.replace(/[<>]/g, '')}`),
    ];
    if (res.aiDiagnosis) {
      lines.push(``, `💼 <i>Auditor Interno:</i> ${res.aiDiagnosis.replace(/[<>]/g, '')}`);
    }
    return lines.join('\n');
  }

  async function buildClienteReport(idempresa, empName, query = '') {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) {
      return `👤 <b>${empName} — Consultar Cliente</b>\n\nEscribe: <code>/cliente nombre</code> (ej. <code>/cliente Juan</code>) para ver su saldo pendiente.`;
    }
    const safe = encodeURIComponent(cleanQ.replace(/[(),]/g, ''));
    const clientes = await dbGet(`clientes?idempresa=eq.${idempresa}&or=(nombre.ilike.*${safe}*,cifnif.ilike.*${safe}*)&select=codcliente,nombre,cifnif,telefono1&limit=5`);
    if (clientes.length === 0) return `👤 <b>${empName}</b>\n\nNo se encontró cliente con "${cleanQ}".`;
    const codes = clientes.map(c => c.codcliente).join(',');
    const facsPtes = await dbGet(`facturascli?idempresa=eq.${idempresa}&codcliente=in.(${codes})&or=(pagada.is.false,pagada.is.null)&select=codcliente,total&limit=200`);
    const saldoMap = {};
    for (const f of facsPtes) saldoMap[f.codcliente] = (saldoMap[f.codcliente] || 0) + Number(f.total || 0);
    const lines = [`👤 <b>${empName} — Clientes "${cleanQ}"</b>`, ``];
    for (const c of clientes) {
      lines.push(`• <b>${c.nombre}</b> (${c.codcliente})${c.telefono1 ? ` · ${c.telefono1}` : ''}\n  Saldo pendiente: <b>RD$ ${fmt(saldoMap[c.codcliente] || 0)}</b>`);
    }
    return lines.join('\n');
  }

  async function buildComisionesReport(idempresa, empName) {
    const monthStart = `${getRdNow().toISOString().split('T')[0].slice(0, 7)}-01`;
    const [barberos, citas] = await Promise.all([
      dbGet(`barberia_barberos?id_empresa=eq.${idempresa}&select=id,nombre&limit=50`),
      dbGet(`barberia_citas?id_empresa=eq.${idempresa}&estado=eq.completada&fecha=gte.${monthStart}&select=id_barbero,total,comision_generada&limit=500`),
    ]);
    if (barberos.length === 0 && citas.length === 0) {
      return `✂️ <b>${empName} — Comisiones</b>\n\nNo hay citas completadas con comisiones registradas este mes.`;
    }
    const nameMap = new Map(barberos.map(b => [b.id, b.nombre]));
    const totals = {};
    for (const c of citas) {
      const bName = nameMap.get(c.id_barbero) || 'Sin asignar';
      if (!totals[bName]) totals[bName] = { ventas: 0, comision: 0, count: 0 };
      totals[bName].ventas += Number(c.total || 0);
      totals[bName].comision += Number(c.comision_generada || 0);
      totals[bName].count++;
    }
    const entries = Object.entries(totals);
    if (entries.length === 0) return `✂️ <b>${empName} — Comisiones</b>\n\nSin citas completadas en lo que va de mes.`;
    const lines = [`✂️ <b>${empName} — Comisiones del Mes</b>`, ``];
    for (const [nombre, d] of entries) {
      lines.push(`• <b>${nombre}</b> (${d.count} citas): Ventas RD$ ${fmt(d.ventas)} · Comisión <b>RD$ ${fmt(d.comision)}</b>`);
    }
    return lines.join('\n');
  }

  async function handleTelegramCommand(token, chatId, rawText, callbackId = null) {
    const text = String(rawText || '').trim();
    const authCompanies = await getAuthorizedCompaniesForChat(chatId);
    if (callbackId) await tgCall(token, 'answerCallbackQuery', { callback_query_id: callbackId }).catch(() => {});

    if (authCompanies.length === 0) {
      await sendTelegramMessage(
        token,
        chatId,
        `👋 Hola! Tu Chat ID es <code>${chatId}</code>.\n\nAún no estás vinculado a ninguna empresa activa. Pide al administrador agregar este Chat ID en <b>Panel Admin → Empresas → Integraciones</b>.`
      );
      return;
    }

    if (text.startsWith('select_emp:')) {
      const targetId = Number(text.split(':')[1]);
      if (authCompanies.some(c => c.idempresa === targetId)) {
        selectedCompanyByChat.set(String(chatId), targetId);
      }
    }

    let activeId = selectedCompanyByChat.get(String(chatId));
    if (!activeId || !authCompanies.some(c => c.idempresa === activeId)) {
      activeId = authCompanies[0].idempresa;
      selectedCompanyByChat.set(String(chatId), activeId);
    }
    const activeCfg = authCompanies.find(c => c.idempresa === activeId);
    const empName = activeCfg.empresaNombre;
    const menu = buildFloatingMenu(authCompanies.length > 1);

    const cmd = text.toLowerCase();
    if (cmd === 'cmd:empresas') {
      const keyboard = authCompanies.map(c => ([{
        text: `${c.idempresa === activeId ? '✅ ' : ''}${c.empresaNombre}`,
        callback_data: `select_emp:${c.idempresa}`,
      }]));
      await sendTelegramMessage(token, chatId, `🏢 Selecciona la empresa a consultar (Solo Lectura):`, { inline_keyboard: keyboard });
      return;
    }
    if (cmd.startsWith('/start') || cmd === '/menu' || cmd.startsWith('select_emp:')) {
      await sendTelegramMessage(token, chatId, `🤖 <b>Asistente Solo Lectura — ${empName}</b>\n\nElige una consulta rápida con los botones:`, menu);
      return;
    }
    if (cmd === '/hoy' || cmd === 'cmd:hoy') {
      const { text: rep } = await buildDailySummaryText(activeId, activeCfg.usar_ia_ollama !== false);
      await sendTelegramMessage(token, chatId, rep, menu);
      return;
    }
    if (cmd === '/caja' || cmd === 'cmd:caja') {
      await sendTelegramMessage(token, chatId, await buildCajaReport(activeId, empName), menu);
      return;
    }
    if (cmd === '/cxc' || cmd === 'cmd:cxc') {
      await sendTelegramMessage(token, chatId, await buildCxcReport(activeId, empName), menu);
      return;
    }
    if (cmd.startsWith('/stock') || cmd === 'cmd:stock') {
      const q = cmd.startsWith('/stock') ? text.slice(6).trim() : '';
      await sendTelegramMessage(token, chatId, await buildStockReport(activeId, empName, q), menu);
      return;
    }
    if (cmd === '/ncf' || cmd === 'cmd:ncf') {
      await sendTelegramMessage(token, chatId, await buildNcfReport(activeId, empName), menu);
      return;
    }
    if (cmd === '/auditoria' || cmd === 'cmd:auditoria') {
      await sendTelegramMessage(token, chatId, await buildAuditReport(activeId), menu);
      return;
    }
    if (cmd.startsWith('/cliente')) {
      await sendTelegramMessage(token, chatId, await buildClienteReport(activeId, empName, text.slice(8).trim()), menu);
      return;
    }
    if (cmd === '/comisiones' || cmd === 'cmd:comisiones') {
      await sendTelegramMessage(token, chatId, await buildComisionesReport(activeId, empName), menu);
      return;
    }

    await sendTelegramMessage(token, chatId, `💼 <b>${empName}</b> — Usa los botones o comandos: <code>/hoy</code>, <code>/caja</code>, <code>/cxc</code>, <code>/stock</code>, <code>/ncf</code>, <code>/cliente</code>, <code>/comisiones</code>, <code>/auditoria</code>`, menu);
  }

  // Poller único de getUpdates (cada 3s) para botones flotantes, comandos y caché de recentChats
  function startTelegramPoller() {
    if (pollerStarted) return;
    pollerStarted = true;

    (async () => {
      const bot = await getMasterBot();
      if (bot.token) {
        tgCall(bot.token, 'setMyCommands', {
          commands: [
            { command: 'menu', description: 'Abrir botones rápidos' },
            { command: 'hoy', description: 'Resumen de ventas y gastos de hoy' },
            { command: 'caja', description: 'Ver turnos de caja abiertos' },
            { command: 'cxc', description: 'Cuentas por cobrar y academia' },
            { command: 'stock', description: 'Productos bajo stock o buscar' },
            { command: 'ncf', description: 'Comprobantes NCF disponibles' },
            { command: 'auditoria', description: 'Auditar cuadre contable y stock' },
          ],
        }).catch(() => {});
      }
    })();

    setInterval(async () => {
      try {
        const bot = await getMasterBot();
        if (!bot.token) return;
        const data = await tgCall(bot.token, 'getUpdates', {
          offset: lastUpdateOffset,
          limit: 25,
          timeout: 0,
          allowed_updates: ['message', 'callback_query', 'my_chat_member'],
        });
        if (!data?.ok || !Array.isArray(data.result)) return;

        for (const u of data.result) {
          lastUpdateOffset = Math.max(lastUpdateOffset, u.update_id + 1);
          if (u.callback_query) {
            const cq = u.callback_query;
            const cid = cq.message?.chat?.id;
            if (cid) await handleTelegramCommand(bot.token, cid, cq.data, cq.id);
            continue;
          }
          const msg = u.message || u.edited_message || u.my_chat_member;
          const chat = msg?.chat;
          if (chat?.id) {
            const label = chat.title || chat.username || chat.first_name || 'Chat Telegram';
            recentChats.set(String(chat.id), { chat_id: String(chat.id), label, text: msg?.text || '', ts: Date.now() });
            if (msg?.text) await handleTelegramCommand(bot.token, chat.id, msg.text, null);
          }
        }
      } catch {}
    }, 3000);
  }

  startTelegramPoller();

  app.post('/api/telegram/detect-chat', async (req, res) => {
    try {
      const { idempresa } = req.body || {};
      const bot = await getMasterBot();
      if (!bot.token) return res.status(400).json({ ok: false, error: 'Bot Token maestro no configurado en Panel Admin.' });

      const allRecent = Array.from(recentChats.values()).sort((a, b) => b.ts - a.ts);
      const tag = idempresa ? `emp_${idempresa}` : null;
      let found = tag ? allRecent.find(c => c.text.includes(tag)) : null;
      if (!found) found = allRecent[0] || null;

      if (!found) {
        return res.json({
          ok: false,
          bot_username: bot.username,
          error: `No hay mensajes recientes. Abre @${bot.username}, presiona Iniciar (/start) y vuelve a intentar.`,
        });
      }
      return res.json({ ok: true, chat_id: found.chat_id, chat_label: found.label, bot_username: bot.username });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/telegram/test', async (req, res) => {
    try {
      const { idempresa, chat_id, destinatarios, usar_ia_ollama = true } = req.body || {};
      const chatIds = getRecipientChatIds({ chat_id, destinatarios });
      if (!idempresa || chatIds.length === 0) return res.status(400).json({ ok: false, error: 'Falta idempresa o al menos un chat_id.' });
      const bot = await getMasterBot();
      if (!bot.token) return res.status(400).json({ ok: false, error: 'Bot Token maestro no configurado en Panel Admin.' });

      const { text, usedOllama } = await buildDailySummaryText(idempresa, usar_ia_ollama);
      const tg = await sendToAllRecipients(bot.token, chatIds, `🧪 <b>MENSAJE DE PRUEBA</b>\n` + text, buildFloatingMenu(false));
      if (!tg.ok) return res.status(400).json({ ok: false, error: tg.error });
      return res.json({ ok: true, used_ollama: usedOllama, sent_count: tg.sentCount, preview: text });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/telegram/notify', async (req, res) => {
    try {
      const { idempresa, evento, titulo, detalle, usar_ia_ollama } = req.body || {};
      if (!idempresa || !titulo) return res.status(400).json({ ok: false, error: 'Falta idempresa o titulo.' });
      const cfgRows = await dbGet(`empresa_telegram_config?idempresa=eq.${idempresa}&limit=1`);
      const cfg = cfgRows?.[0];
      const chatIds = getRecipientChatIds(cfg);
      if (!cfg?.activo || chatIds.length === 0) return res.json({ ok: true, skipped: true, reason: 'Telegram no activo para esta empresa.' });
      const reglas = cfg.reglas || {};
      if (evento && reglas[evento] === false) return res.json({ ok: true, skipped: true, reason: `Regla ${evento} desactivada.` });
      const bot = await getMasterBot();
      if (!bot.token) return res.status(400).json({ ok: false, error: 'Bot Token maestro no configurado.' });

      let bodyText = String(detalle || '').replace(/[<>]/g, '');
      if ((usar_ia_ollama ?? cfg.usar_ia_ollama) && bodyText && typeof ollamaGenerate === 'function') {
        try {
          const ai = await ollamaGenerate(`Resume en 1 oración clara en español esta alerta de negocio: ${titulo} - ${bodyText}`, { temperature: 0.1 });
          if (ai?.trim()) bodyText += `\n\n💼 <i>Auditor Interno:</i> ${ai.trim().replace(/[<>]/g, '')}`;
        } catch {}
      }

      const msg = `🔔 <b>${String(titulo).replace(/[<>]/g, '')}</b>\n${bodyText}`;
      const tg = await sendToAllRecipients(bot.token, chatIds, msg);
      return res.json({ ok: tg.ok, sent_count: tg.sentCount, error: tg.error });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Cron cada 5 minutos: Resumen diario, Auditor proactivo de discrepancias, Caja abierta tarde y Resumen semanal/mensual
  setInterval(async () => {
    try {
      const bot = await getMasterBot();
      if (!bot.token) return;
      const nowRD = getRdNow();
      const today = nowRD.toISOString().split('T')[0];
      const hhmm = nowRD.toISOString().slice(11, 16);
      const dayOfWeek = nowRD.getUTCDay(); // 1 = Lunes
      const dayOfMonth = nowRD.getUTCDate();

      const configs = await dbGet(`empresa_telegram_config?activo=eq.true&select=*&limit=200`);
      for (const cfg of configs) {
        const chatIds = getRecipientChatIds(cfg);
        if (chatIds.length === 0) continue;
        const menu = buildFloatingMenu(false);

        // 1. Resumen diario a la hora configurada
        const target = cfg.hora_resumen || '20:00';
        if (cfg.reglas?.resumen_diario !== false && cfg.ultimo_resumen_fecha !== today && hhmm >= target) {
          const { text } = await buildDailySummaryText(cfg.idempresa, cfg.usar_ia_ollama !== false);
          const tg = await sendToAllRecipients(bot.token, chatIds, text, menu);
          if (tg.ok) await dbUpsert('empresa_telegram_config', { idempresa: cfg.idempresa, ultimo_resumen_fecha: today });
        }

        // 2. Auditor proactivo de discrepancias (una vez al día después de las 20:10, solo si hay fallos)
        const auditKey = `audit:${cfg.idempresa}:${today}`;
        if (hhmm >= '20:10' && !sentAlertsCache.has(auditKey)) {
          sentAlertsCache.add(auditKey);
          const audit = await runCompanyAudit({ dbGet, idempresa: cfg.idempresa, ollamaGenerate, useOllama: cfg.usar_ia_ollama !== false });
          if (audit.hasIssues) {
            const msg = [
              `🚨 <b>Auditoría Automática — ${audit.empName}</b>`,
              `Se detectaron ${audit.discrepancies.length} discrepancia(s):`,
              ...audit.discrepancies.map(d => `• ${d.replace(/[<>]/g, '')}`),
              ...(audit.aiDiagnosis ? [``, `💼 <i>Auditor Interno:</i> ${audit.aiDiagnosis.replace(/[<>]/g, '')}`] : []),
            ].join('\n');
            await sendToAllRecipients(bot.token, chatIds, msg, menu);
          }
        }

        // 3. Alerta de caja olvidada abierta (>= 22:00 RD)
        const cajaKey = `caja:${cfg.idempresa}:${today}`;
        if (hhmm >= '22:00' && !sentAlertsCache.has(cajaKey)) {
          sentAlertsCache.add(cajaKey);
          const openTurnos = await dbGet(`caja_turnos?idempresa=eq.${cfg.idempresa}&estado=eq.ABIERTO&select=id,cajero,nombre_caja&limit=5`);
          if (openTurnos.length > 0) {
            const lista = openTurnos.map(t => `${t.nombre_caja || `Caja #${t.id}`} (${t.cajero || 'Cajero'})`).join(', ');
            await sendToAllRecipients(bot.token, chatIds, `⏰ <b>Alerta de Caja Abierta</b>\nYa son más de las 10:00 PM y sigue(n) abierto(s): <b>${lista}</b>.`, menu);
          }
        }

        // 4. Resumen Semanal (Lunes 08:30 RD) y Mensual (Día 1 08:45 RD)
        if (dayOfWeek === 1 && hhmm >= '08:30' && !sentAlertsCache.has(`sem:${cfg.idempresa}:${today}`)) {
          sentAlertsCache.add(`sem:${cfg.idempresa}:${today}`);
          const d7 = new Date(nowRD.getTime() - 7 * 86400000).toISOString().split('T')[0];
          const d14 = new Date(nowRD.getTime() - 14 * 86400000).toISOString().split('T')[0];
          const [curW, prevW] = await Promise.all([
            dbGet(`facturascli?idempresa=eq.${cfg.idempresa}&fecha=gte.${d7}&fecha=lt.${today}&select=total&limit=3000`),
            dbGet(`facturascli?idempresa=eq.${cfg.idempresa}&fecha=gte.${d14}&fecha=lt.${d7}&select=total&limit=3000`),
          ]);
          const sCur = curW.reduce((s, r) => s + Number(r.total || 0), 0);
          const sPrev = prevW.reduce((s, r) => s + Number(r.total || 0), 0);
          await sendToAllRecipients(
            bot.token,
            chatIds,
            `📅 <b>Resumen Semanal</b>\nÚltimos 7 días: <b>RD$ ${fmt(sCur)}</b> (${curW.length} doc.)\nSemana anterior: RD$ ${fmt(sPrev)} (${prevW.length} doc.)`,
            menu
          );
        }

        if (dayOfMonth === 1 && hhmm >= '08:45' && !sentAlertsCache.has(`mes:${cfg.idempresa}:${today}`)) {
          sentAlertsCache.add(`mes:${cfg.idempresa}:${today}`);
          const prevMonthDate = new Date(Date.UTC(nowRD.getUTCFullYear(), nowRD.getUTCMonth() - 1, 1));
          const prevStart = prevMonthDate.toISOString().split('T')[0];
          const prevFacs = await dbGet(`facturascli?idempresa=eq.${cfg.idempresa}&fecha=gte.${prevStart}&fecha=lt.${today}&select=total&limit=5000`);
          const sMonth = prevFacs.reduce((s, r) => s + Number(r.total || 0), 0);
          await sendToAllRecipients(
            bot.token,
            chatIds,
            `📆 <b>Cierre Mensual (${prevStart.slice(0, 7)})</b>\nTotal facturado: <b>RD$ ${fmt(sMonth)}</b> en ${prevFacs.length} documento(s).`,
            menu
          );
        }
      }
    } catch (err) {
      console.warn('[Telegram Cron] Error:', err.message);
    }
  }, 5 * 60 * 1000);
}
