/**
 * Monitor Proactivo de Errores (system_error_logs) + Bot de Bugs en Telegram
 * Botones inline:
 *   - ✅ Marcar Resuelto (actualiza resuelto = true en BD y edita mensaje)
 *   - 🔍 Analizar Solución (IA) (consulta Ollama y responde diagnóstico en Telegram)
 */
export function registerTelegramBugsRoutes(app, { insforgeUrl, insforgeKey, schema, ollamaGenerate }) {
  const base = (insforgeUrl || '').replace(/\/$/, '');
  const headers = {
    apikey: insforgeKey,
    Authorization: `Bearer ${insforgeKey}`,
    'Content-Type': 'application/json',
    'Accept-Profile': schema,
    'Content-Profile': schema,
  };

  let lastUpdateOffset = 0;
  let pollerStarted = false;
  const recentDedupe = new Map(); // key -> timestamp

  async function dbGet(path) {
    const res = await fetch(`${base}/api/database/records/${path}`, { headers });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  async function dbPatch(path, body) {
    const res = await fetch(`${base}/api/database/records/${path}`, {
      method: 'PATCH',
      headers: { ...headers, Prefer: 'return=representation' },
      body: JSON.stringify(body),
    });
    return res.ok;
  }

  async function tgCall(token, method, body) {
    const resp = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return resp.json();
  }

  async function getBugsBotConfig() {
    const rows = await dbGet(`notificaciones_config?tipo=eq.global_alerts&select=config&limit=1`);
    const cfg = rows?.[0]?.config || {};
    const token = String(cfg.telegram_bugs_bot_token || '').trim();
    const chatId = String(cfg.telegram_bugs_chat_id || cfg.telegram_chat_id || '').trim();
    const activo = cfg.telegram_bugs_activo !== false && Boolean(token && chatId);
    return { activo, token, chatId, masterToken: String(cfg.telegram_bot_token || '').trim() };
  }

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  async function sendBugAlert(token, chatId, errRow, empresaNombre) {
    const text = [
      `🐞 <b>Nuevo Error en el Sistema (#${errRow.id})</b>`,
      `🏢 <b>Empresa:</b> ${escHtml(empresaNombre || `ID ${errRow.idempresa || '?'}`)}`,
      `📍 <b>Tipo / Ruta:</b> ${escHtml(errRow.tipo || 'Error')} — <code>${escHtml(errRow.ruta || errRow.url || 'N/A')}</code>`,
      `👤 <b>Usuario:</b> ${escHtml(errRow.usuario_email || errRow.usuario || 'Sistema')}`,
      ``,
      `💬 <b>Mensaje:</b>`,
      `<pre>${escHtml((errRow.mensaje || '').slice(0, 600))}</pre>`
    ].join('\n');

    const replyMarkup = {
      inline_keyboard: [
        [
          { text: '✅ Marcar Resuelto', callback_data: `bug_resolve:${errRow.id}` },
          { text: '🔍 Analizar Solución (IA)', callback_data: `bug_analyze:${errRow.id}` }
        ]
      ]
    };

    return tgCall(token, 'sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: replyMarkup
    });
  }

  async function handleBugCallback(token, cb) {
    const data = String(cb.data || '');
    const chatId = cb.message?.chat?.id;
    const messageId = cb.message?.message_id;

    if (data.startsWith('bug_resolve:')) {
      const id = Number(data.split(':')[1]);
      if (!id) return;
      const ok = await dbPatch(`system_error_logs?id=eq.${id}`, { resuelto: true });
      await tgCall(token, 'answerCallbackQuery', {
        callback_query_id: cb.id,
        text: ok ? '✅ Marcado como resuelto' : '⚠️ Error actualizando BD'
      });
      if (ok && chatId && messageId) {
        const origText = cb.message?.text || '';
        await tgCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: `${origText}\n\n✅ <b>RESUELTO desde Telegram</b>`,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] }
        }).catch(() => {});
      }
      return;
    }

    if (data.startsWith('bug_analyze:')) {
      const id = Number(data.split(':')[1]);
      if (!id) return;
      await tgCall(token, 'answerCallbackQuery', {
        callback_query_id: cb.id,
        text: '🤖 Analizando causa y solución...'
      });

      const rows = await dbGet(`system_error_logs?id=eq.${id}&limit=1`);
      const errRow = rows?.[0];
      if (!errRow) {
        await tgCall(token, 'sendMessage', { chat_id: chatId, text: `⚠️ No encontré el error #${id}.` });
        return;
      }

      let diagnosis = 'No se pudo conectar con Ollama para analizar este error.';
      if (typeof ollamaGenerate === 'function') {
        const prompt = `Eres un Ingeniero Senior de React + PostgreSQL/PostgREST (Salvathore Fact OS).
Analiza este error real ocurrido en producción y responde en español de forma MUY concisa (máximo 6 líneas):
1) Causa probable
2) Archivo o componente donde revisar
3) Solución concreta

Tipo: ${errRow.tipo || 'N/A'}
Ruta: ${errRow.ruta || errRow.url || 'N/A'}
Mensaje: ${errRow.mensaje || 'N/A'}
Stack/Detalle: ${String(errRow.stack || errRow.detalle || '').slice(0, 800)}`;

        const aiText = await ollamaGenerate(prompt).catch(() => '');
        if (aiText) diagnosis = aiText;
      }

      await tgCall(token, 'sendMessage', {
        chat_id: chatId,
        text: `🔍 <b>Análisis de Error #${id}</b>\n\n${escHtml(diagnosis)}`,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: '✅ Marcar Resuelto', callback_data: `bug_resolve:${id}` }]]
        }
      });
    }
  }

  async function pollBugsUpdates() {
    try {
      const { activo, token, masterToken } = await getBugsBotConfig();
      if (!activo || !token || token === masterToken) return;
      const resp = await fetch(
        `https://api.telegram.org/bot${encodeURIComponent(token)}/getUpdates?offset=${lastUpdateOffset}&timeout=0&limit=25`
      ).then(r => r.json()).catch(() => null);
      if (!resp?.ok || !Array.isArray(resp.result)) return;

      for (const upd of resp.result) {
        lastUpdateOffset = Math.max(lastUpdateOffset, Number(upd.update_id) + 1);
        if (upd.callback_query) {
          await handleBugCallback(token, upd.callback_query);
        }
      }
    } catch {}
  }

  async function checkNewErrors() {
    try {
      const { activo, token, chatId } = await getBugsBotConfig();
      if (!activo || !token || !chatId) return;

      const errors = await dbGet(`system_error_logs?resuelto=eq.false&notificado_telegram=eq.false&order=id.desc&limit=10`);
      if (!errors.length) return;

      const empresas = await dbGet(`empresas?select=idempresa,nombre,nombrecorto`);
      const empMap = new Map(empresas.map(e => [Number(e.idempresa), e.nombrecorto || e.nombre]));

      const now = Date.now();
      for (const errRow of errors) {
        const dedupeKey = `${errRow.idempresa || 0}:${String(errRow.mensaje || '').slice(0, 80)}`;
        const lastSent = recentDedupe.get(dedupeKey) || 0;
        if (now - lastSent < 10 * 60 * 1000) {
          await dbPatch(`system_error_logs?id=eq.${errRow.id}`, { notificado_telegram: true });
          continue;
        }
        recentDedupe.set(dedupeKey, now);

        const empName = empMap.get(Number(errRow.idempresa)) || `Empresa #${errRow.idempresa || '?'}`;
        await sendBugAlert(token, chatId, errRow, empName);
        await dbPatch(`system_error_logs?id=eq.${errRow.id}`, { notificado_telegram: true });
      }
    } catch {}
  }

  // Endpoint para probar el Bot de Bugs desde Panel Admin
  app.post('/api/telegram/bugs/test', async (req, res) => {
    try {
      const { bot_token, chat_id } = req.body || {};
      const cfg = await getBugsBotConfig();
      const token = String(bot_token || cfg.token || '').trim();
      const chatId = String(chat_id || cfg.chatId || '').trim();
      if (!token || !chatId) {
        return res.status(400).json({ ok: false, error: 'Falta Bot Token o Chat ID del Bot de Bugs.' });
      }
      const tg = await tgCall(token, 'sendMessage', {
        chat_id: chatId,
        text: '🐞 <b>Bot de Bugs Salvathore Fact OS conectado.</b>\nRecibirás alertas en tiempo real cuando ocurra un error en cualquier empresa, con botones para analizar y marcar como resuelto.',
        parse_mode: 'HTML'
      });
      if (!tg?.ok) return res.status(400).json({ ok: false, error: tg?.description || 'Error enviando prueba.' });
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  if (!pollerStarted) {
    pollerStarted = true;
    setInterval(pollBugsUpdates, 4000);
    setInterval(checkNewErrors, 45000);
  }
}
