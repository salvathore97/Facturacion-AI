/**
 * Rutas de Notificaciones Telegram Multi-Tenant + Resumen Inteligente con Ollama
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

  async function sendTelegramMessage(token, chatId, text) {
    const resp = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: String(chatId).trim(),
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });
    return resp.json();
  }

  async function buildDailySummaryText(idempresa, useOllama = true) {
    const nowRD = new Date(Date.now() - 4 * 3600 * 1000);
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
    ];
    if (hasAcademia) {
      queries.push(
        dbGet(`audit_log?idempresa=eq.${idempresa}&modulo=eq.ACADEMIA&accion=eq.COBRO_MATRICULA&fecha=gte.${today}T00:00:00&select=detalle&limit=200`),
        dbGet(`audit_log?idempresa=eq.${idempresa}&modulo=eq.ACADEMIA&accion=eq.COBRO_MATRICULA&fecha=gte.${monthStart}T00:00:00&select=detalle&limit=1000`),
        dbGet(`academia_inscripciones?idempresa=eq.${idempresa}&estado=neq.cancelado&select=precio_acordado,monto_pagado&limit=1000`)
      );
    }

    const results = await Promise.all(queries);
    const [facRows, facMonthRows, cxcRows, gastoRows, lowStockRows] = results;
    const acadHoyRows = hasAcademia ? (results[5] || []) : [];
    const acadMesRows = hasAcademia ? (results[6] || []) : [];
    const inscRows = hasAcademia ? (results[7] || []) : [];

    const fmt = (n) => Number(n || 0).toLocaleString('es-DO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const sumAcadLogs = (arr) => arr.reduce((s, a) => {
      const d = a.detalle || {};
      return s + Number(d.monto || d.monto_abonado || d.importe || d.total || 0);
    }, 0);

    const totalVentas = facRows.reduce((s, f) => s + Number(f.total || 0), 0);
    const cantFacturas = facRows.length;
    const totalMes = facMonthRows.reduce((s, f) => s + Number(f.total || 0), 0);
    const totalCxCFacturas = cxcRows.reduce((s, f) => s + Number(f.total || 0), 0);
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
    const lowStockPreview = lowStockRows
      .slice(0, 3)
      .map(p => `${p.descripcion || p.referencia} (${p.stockfis ?? 0})`)
      .join(', ');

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
    ];

    if (hasAcademia) {
      lines.push(
        ``,
        `🎓 <b>Módulo Academia:</b>`,
        `  • Cobrado Hoy: RD$ ${fmt(totalAcademiaHoy)} | Mes: RD$ ${fmt(totalAcademiaMes)}`,
        `  • Cobro Pendiente (Alumnos): RD$ ${fmt(acadPendiente)} (${acadPendienteCount} ptes.)`
      );
    }

    lines.push(
      ``,
      `📦 <b>Stock bajo (≤5):</b> ${lowStockRows.length} producto(s)${lowStockPreview ? ` — <i>${lowStockPreview.replace(/[<>]/g, '')}</i>` : ''}`
    );

    if (aiInsight) {
      lines.push(``, `💼 <i>Auditor Interno:</i> ${aiInsight.replace(/[<>]/g, '')}`);
    }
    return { text: lines.join('\n'), usedOllama: Boolean(aiInsight) };
  }

  app.post('/api/telegram/detect-chat', async (req, res) => {
    try {
      const { idempresa } = req.body || {};
      const bot = await getMasterBot();
      if (!bot.token) {
        return res.status(400).json({ ok: false, error: 'Bot Token maestro no configurado en Panel Admin.' });
      }
      const resp = await fetch(`https://api.telegram.org/bot${encodeURIComponent(bot.token)}/getUpdates?limit=30`);
      const data = await resp.json();
      if (!data?.ok) {
        return res.status(400).json({ ok: false, error: data?.description || 'Error consultando Telegram.' });
      }
      const updates = Array.isArray(data.result) ? data.result : [];
      const tag = idempresa ? `emp_${idempresa}` : null;

      let foundChat = null;
      if (tag) {
        for (let i = updates.length - 1; i >= 0; i--) {
          const msg = updates[i].message || updates[i].edited_message;
          if (msg?.text && msg.text.includes(tag) && msg.chat?.id) {
            foundChat = msg.chat;
            break;
          }
        }
      }
      if (!foundChat) {
        for (let i = updates.length - 1; i >= 0; i--) {
          const u = updates[i];
          const chat = u.message?.chat || u.edited_message?.chat || u.my_chat_member?.chat || u.channel_post?.chat;
          if (chat?.id) {
            foundChat = chat;
            break;
          }
        }
      }

      if (!foundChat) {
        return res.json({
          ok: false,
          bot_username: bot.username,
          error: `No hay mensajes recientes. Abre @${bot.username}, presiona Iniciar (/start) y vuelve a intentar.`,
        });
      }

      const label = foundChat.title || foundChat.username || foundChat.first_name || 'Chat Telegram';
      return res.json({
        ok: true,
        chat_id: String(foundChat.id),
        chat_label: label,
        bot_username: bot.username,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  function getRecipientChatIds(cfg) {
    const ids = new Set();
    if (Array.isArray(cfg?.destinatarios)) {
      for (const d of cfg.destinatarios) {
        const cid = typeof d === 'string' ? d.trim() : String(d?.chat_id || '').trim();
        if (cid) ids.add(cid);
      }
    }
    if (cfg?.chat_id && String(cfg.chat_id).trim()) {
      ids.add(String(cfg.chat_id).trim());
    }
    return Array.from(ids);
  }

  async function sendToAllRecipients(token, chatIds, text) {
    const results = await Promise.all(chatIds.map(cid => sendTelegramMessage(token, cid, text)));
    const firstOk = results.find(r => r?.ok);
    const firstErr = results.find(r => !r?.ok);
    return {
      ok: Boolean(firstOk),
      sentCount: results.filter(r => r?.ok).length,
      totalCount: chatIds.length,
      error: firstOk ? null : (firstErr?.description || 'Telegram rechazó el envío.'),
    };
  }

  app.post('/api/telegram/test', async (req, res) => {
    try {
      const { idempresa, chat_id, destinatarios, usar_ia_ollama = true } = req.body || {};
      const chatIds = getRecipientChatIds({ chat_id, destinatarios });
      if (!idempresa || chatIds.length === 0) {
        return res.status(400).json({ ok: false, error: 'Falta idempresa o al menos un chat_id.' });
      }
      const bot = await getMasterBot();
      if (!bot.token) {
        return res.status(400).json({ ok: false, error: 'Bot Token maestro no configurado en Panel Admin.' });
      }
      const { text, usedOllama } = await buildDailySummaryText(idempresa, usar_ia_ollama);
      const header = `🧪 <b>MENSAJE DE PRUEBA</b>\n`;
      const tg = await sendToAllRecipients(bot.token, chatIds, header + text);
      if (!tg.ok) {
        return res.status(400).json({ ok: false, error: tg.error });
      }
      return res.json({ ok: true, used_ollama: usedOllama, sent_count: tg.sentCount, preview: text });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/telegram/notify', async (req, res) => {
    try {
      const { idempresa, evento, titulo, detalle, usar_ia_ollama } = req.body || {};
      if (!idempresa || !titulo) {
        return res.status(400).json({ ok: false, error: 'Falta idempresa o titulo.' });
      }
      const cfgRows = await dbGet(`empresa_telegram_config?idempresa=eq.${idempresa}&limit=1`);
      const cfg = cfgRows?.[0];
      const chatIds = getRecipientChatIds(cfg);
      if (!cfg?.activo || chatIds.length === 0) {
        return res.json({ ok: true, skipped: true, reason: 'Telegram no activo para esta empresa.' });
      }
      const reglas = cfg.reglas || {};
      if (evento && reglas[evento] === false) {
        return res.json({ ok: true, skipped: true, reason: `Regla ${evento} desactivada.` });
      }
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

  // Cron ligero cada 5 minutos para resúmenes diarios programados (hora RD UTC-4)
  setInterval(async () => {
    try {
      const bot = await getMasterBot();
      if (!bot.token) return;
      const nowRD = new Date(Date.now() - 4 * 3600 * 1000);
      const today = nowRD.toISOString().split('T')[0];
      const hhmm = nowRD.toISOString().slice(11, 16);

      const configs = await dbGet(`empresa_telegram_config?activo=eq.true&select=*&limit=200`);
      for (const cfg of configs) {
        const chatIds = getRecipientChatIds(cfg);
        if (chatIds.length === 0) continue;
        if (cfg.reglas?.resumen_diario === false) continue;
        if (cfg.ultimo_resumen_fecha === today) continue;
        const target = cfg.hora_resumen || '20:00';
        if (hhmm < target) continue;

        const { text } = await buildDailySummaryText(cfg.idempresa, cfg.usar_ia_ollama !== false);
        const tg = await sendToAllRecipients(bot.token, chatIds, text);
        if (tg.ok) {
          await dbUpsert('empresa_telegram_config', { idempresa: cfg.idempresa, ultimo_resumen_fecha: today });
        }
      }
    } catch (err) {
      console.warn('[Telegram Cron] Error:', err.message);
    }
  }, 5 * 60 * 1000);
}
