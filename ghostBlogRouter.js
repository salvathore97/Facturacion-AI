import express from 'express';
import crypto from 'crypto';

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function createGhostAdminJwt(adminApiKey) {
  const [id, secret] = String(adminApiKey || '').split(':');
  if (!id || !secret) {
    throw new Error('GHOST_ADMIN_API_KEY inválida. Debe tener formato id:secret.');
  }
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: id }));
  const payload = base64UrlEncode(JSON.stringify({ iat: now, exp: now + 300, aud: '/admin/' }));
  const signature = base64UrlEncode(
    crypto.createHmac('sha256', Buffer.from(secret, 'hex')).update(`${header}.${payload}`).digest()
  );
  return `${header}.${payload}.${signature}`;
}

function slugify(text = '') {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || `post-${Date.now()}`;
}

function getEmpresaInternalTag(idempresa) {
  return {
    name: `#emp-${idempresa}`,
    slug: `hash-emp-${idempresa}`,
  };
}

function normalizePostForClient(post, idempresa) {
  const internalSlug = `hash-emp-${idempresa}`;
  const prefix = `emp${idempresa}-`;
  const rawSlug = String(post.slug || '');
  const cleanSlug = rawSlug.startsWith(prefix) ? rawSlug.slice(prefix.length) : rawSlug;
  const visibleTags = (post.tags || []).filter(
    (t) => t.slug !== internalSlug && !String(t.name || '').startsWith('#emp-')
  );
  const commentsDisabled = String(post.codeinjection_head || '').includes('<!--comments:false-->');

  return {
    id: post.id,
    uuid: post.uuid,
    title: post.title,
    slug: cleanSlug,
    ghost_slug: rawSlug,
    html: post.html || '',
    custom_excerpt: post.custom_excerpt || post.excerpt || '',
    feature_image: post.feature_image || '',
    status: post.status || 'draft',
    published_at: post.published_at || null,
    updated_at: post.updated_at || null,
    created_at: post.created_at || null,
    reading_time: post.reading_time || 1,
    tags: visibleTags.map((t) => ({ id: t.id, name: t.name, slug: t.slug })),
    permitir_comentarios: !commentsDisabled,
  };
}

export function registerGhostBlogRoutes(app, { insforgeUrl, insforgeAnonKey, insforgeServiceKey, schema }) {
  const router = express.Router();
  router.use(express.json({ limit: '12mb' }));

  const getGhostConfig = () => ({
    url: (process.env.GHOST_URL || '').replace(/\/$/, ''),
    contentKey: process.env.GHOST_CONTENT_API_KEY || '',
    adminKey: process.env.GHOST_ADMIN_API_KEY || '',
  });

  async function verifyUserEmpresa(req, idempresa) {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      const err = new Error('Sesión requerida.');
      err.status = 401;
      throw err;
    }
    const token = authHeader.slice(7).trim();
    const userRes = await fetch(`${insforgeUrl}/api/auth/user`, {
      headers: {
        apikey: insforgeAnonKey || insforgeServiceKey,
        Authorization: `Bearer ${token}`,
      },
    });
    if (!userRes.ok) {
      const err = new Error('Token de sesión inválido o expirado.');
      err.status = 401;
      throw err;
    }
    const userJson = await userRes.json();
    const email = userJson?.email || userJson?.user?.email;
    if (!email) {
      const err = new Error('Usuario no identificado.');
      err.status = 401;
      throw err;
    }
    const profRes = await fetch(
      `${insforgeUrl}/api/database/records/profiles?select=idempresa,is_superadmin,nick&email=eq.${encodeURIComponent(email)}&limit=1`,
      {
        headers: {
          apikey: insforgeServiceKey,
          Authorization: `Bearer ${insforgeServiceKey}`,
          'Accept-Profile': schema,
        },
      }
    );
    const profList = profRes.ok ? await profRes.json() : [];
    const profile = Array.isArray(profList) ? profList[0] : null;
    if (!profile) {
      const err = new Error('Perfil de usuario no encontrado.');
      err.status = 403;
      throw err;
    }
    if (!profile.is_superadmin && Number(profile.idempresa) !== Number(idempresa)) {
      const err = new Error('No tienes permiso para gestionar el blog de esta empresa.');
      err.status = 403;
      throw err;
    }
    return profile;
  }

  async function ghostAdminFetch(path, opts = {}) {
    const { url, adminKey } = getGhostConfig();
    if (!url || !adminKey) {
      const err = new Error('Ghost CMS no está configurado en el servidor (GHOST_URL / GHOST_ADMIN_API_KEY).');
      err.status = 503;
      throw err;
    }
    const token = createGhostAdminJwt(adminKey);
    const res = await fetch(`${url}/ghost/api/admin${path}`, {
      ...opts,
      headers: {
        Authorization: `Ghost ${token}`,
        ...(opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
    });
    const txt = await res.text();
    let parsed = null;
    try {
      parsed = txt ? JSON.parse(txt) : null;
    } catch {
      parsed = { raw: txt };
    }
    if (!res.ok) {
      const msg = parsed?.errors?.[0]?.message || parsed?.errors?.[0]?.context || `Ghost Admin ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return parsed;
  }

  async function ghostContentFetch(path) {
    const { url, contentKey } = getGhostConfig();
    if (!url || !contentKey) {
      const err = new Error('Ghost Content API no configurada en el servidor.');
      err.status = 503;
      throw err;
    }
    const sep = path.includes('?') ? '&' : '?';
    const res = await fetch(`${url}/ghost/api/content${path}${sep}key=${encodeURIComponent(contentKey)}`);
    const txt = await res.text();
    const parsed = txt ? JSON.parse(txt) : null;
    if (!res.ok) {
      const msg = parsed?.errors?.[0]?.message || `Ghost Content ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return parsed;
  }

  // Estado de conexión Ghost
  router.get('/status', (req, res) => {
    const { url, contentKey, adminKey } = getGhostConfig();
    res.json({
      ok: true,
      configured: Boolean(url && contentKey && adminKey),
      ghostUrl: url ? url.replace(/^(https?:\/\/[^/]+).*$/, '$1') : null,
    });
  });

  // ── PÚBLICO: Listar artículos de una empresa ──
  router.get('/public/posts', async (req, res) => {
    try {
      const idempresa = Number(req.query.idempresa);
      if (!idempresa) return res.status(400).json({ ok: false, error: 'idempresa requerido' });
      const internalSlug = `hash-emp-${idempresa}`;
      const data = await ghostContentFetch(
        `/posts/?include=tags&filter=${encodeURIComponent(`tag:${internalSlug}`)}&limit=50&order=published_at%20desc`
      );
      const posts = (data?.posts || []).map((p) => normalizePostForClient(p, idempresa));
      res.json({ ok: true, posts });
    } catch (err) {
      res.status(err.status || 500).json({ ok: false, error: err.message });
    }
  });

  // ── PÚBLICO: Leer un artículo por slug limpio ──
  router.get('/public/post', async (req, res) => {
    try {
      const idempresa = Number(req.query.idempresa);
      const slug = String(req.query.slug || '').trim();
      if (!idempresa || !slug) return res.status(400).json({ ok: false, error: 'idempresa y slug requeridos' });
      const internalSlug = `hash-emp-${idempresa}`;
      const fullSlug = slug.startsWith(`emp${idempresa}-`) ? slug : `emp${idempresa}-${slug}`;
      const filter = `tag:${internalSlug}+slug:${fullSlug}`;
      const data = await ghostContentFetch(
        `/posts/?include=tags&filter=${encodeURIComponent(filter)}&limit=1`
      );
      const post = data?.posts?.[0];
      if (!post) return res.status(404).json({ ok: false, error: 'Artículo no encontrado' });
      res.json({ ok: true, post: normalizePostForClient(post, idempresa) });
    } catch (err) {
      res.status(err.status || 500).json({ ok: false, error: err.message });
    }
  });

  // ── ADMIN ERP: Listar posts (borradores y publicados) de la empresa ──
  router.get('/admin/posts', async (req, res) => {
    try {
      const idempresa = Number(req.query.idempresa);
      if (!idempresa) return res.status(400).json({ ok: false, error: 'idempresa requerido' });
      await verifyUserEmpresa(req, idempresa);

      const internalSlug = `hash-emp-${idempresa}`;
      const data = await ghostAdminFetch(
        `/posts/?formats=html&include=tags&filter=${encodeURIComponent(`tag:${internalSlug}`)}&limit=100&order=updated_at%20desc`
      );
      const posts = (data?.posts || []).map((p) => normalizePostForClient(p, idempresa));
      res.json({ ok: true, posts });
    } catch (err) {
      res.status(err.status || 500).json({ ok: false, error: err.message });
    }
  });

  // ── ADMIN ERP: Crear post con tag automático #emp-{idempresa} ──
  router.post('/admin/posts', async (req, res) => {
    try {
      const { idempresa, title, html, custom_excerpt, feature_image, status, tags, permitir_comentarios, slug } = req.body || {};
      const empId = Number(idempresa);
      if (!empId || !String(title || '').trim()) {
        return res.status(400).json({ ok: false, error: 'idempresa y title son obligatorios' });
      }
      await verifyUserEmpresa(req, empId);

      const cleanSlug = slugify(slug || title);
      const ghostSlug = `emp${empId}-${cleanSlug}`;
      const internalTag = getEmpresaInternalTag(empId);
      const extraTags = Array.isArray(tags)
        ? tags
            .map((t) => (typeof t === 'string' ? t.trim() : t?.name?.trim()))
            .filter((n) => n && !n.startsWith('#emp-'))
            .map((name) => ({ name }))
        : [];

      const payload = {
        posts: [
          {
            title: String(title).trim(),
            slug: ghostSlug,
            html: String(html || '<p></p>'),
            custom_excerpt: String(custom_excerpt || '').slice(0, 300),
            feature_image: feature_image || null,
            status: status === 'published' ? 'published' : 'draft',
            tags: [internalTag, ...extraTags],
            codeinjection_head: permitir_comentarios === false ? '<!--comments:false-->' : '<!--comments:true-->',
          },
        ],
      };

      const data = await ghostAdminFetch('/posts/?source=html&include=tags', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      res.json({ ok: true, post: normalizePostForClient(data.posts[0], empId) });
    } catch (err) {
      res.status(err.status || 500).json({ ok: false, error: err.message });
    }
  });

  // ── ADMIN ERP: Actualizar post verificando pertenencia al tag de la empresa ──
  router.put('/admin/posts/:id', async (req, res) => {
    try {
      const postId = req.params.id;
      const { idempresa, title, html, custom_excerpt, feature_image, status, tags, permitir_comentarios, slug } = req.body || {};
      const empId = Number(idempresa);
      if (!empId) return res.status(400).json({ ok: false, error: 'idempresa requerido' });
      await verifyUserEmpresa(req, empId);

      const existingRes = await ghostAdminFetch(`/posts/${encodeURIComponent(postId)}/?include=tags`);
      const existing = existingRes?.posts?.[0];
      if (!existing) return res.status(404).json({ ok: false, error: 'Artículo no encontrado' });

      const internalTag = getEmpresaInternalTag(empId);
      const ownsPost = (existing.tags || []).some((t) => t.slug === internalTag.slug);
      if (!ownsPost) return res.status(403).json({ ok: false, error: 'Este artículo pertenece a otra empresa.' });

      const cleanSlug = slug ? slugify(slug) : undefined;
      const ghostSlug = cleanSlug ? `emp${empId}-${cleanSlug}` : existing.slug;
      const extraTags = Array.isArray(tags)
        ? tags
            .map((t) => (typeof t === 'string' ? t.trim() : t?.name?.trim()))
            .filter((n) => n && !n.startsWith('#emp-'))
            .map((name) => ({ name }))
        : [];

      const payload = {
        posts: [
          {
            title: title !== undefined ? String(title).trim() : existing.title,
            slug: ghostSlug,
            html: html !== undefined ? String(html) : existing.html,
            custom_excerpt: custom_excerpt !== undefined ? String(custom_excerpt).slice(0, 300) : existing.custom_excerpt,
            feature_image: feature_image !== undefined ? (feature_image || null) : existing.feature_image,
            status: status === 'published' ? 'published' : 'draft',
            tags: [internalTag, ...extraTags],
            codeinjection_head: permitir_comentarios === false ? '<!--comments:false-->' : '<!--comments:true-->',
            updated_at: existing.updated_at,
          },
        ],
      };

      const data = await ghostAdminFetch(`/posts/${encodeURIComponent(postId)}/?source=html&include=tags`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      res.json({ ok: true, post: normalizePostForClient(data.posts[0], empId) });
    } catch (err) {
      res.status(err.status || 500).json({ ok: false, error: err.message });
    }
  });

  // ── ADMIN ERP: Eliminar post verificando pertenencia ──
  router.delete('/admin/posts/:id', async (req, res) => {
    try {
      const postId = req.params.id;
      const empId = Number(req.query.idempresa);
      if (!empId) return res.status(400).json({ ok: false, error: 'idempresa requerido' });
      await verifyUserEmpresa(req, empId);

      const existingRes = await ghostAdminFetch(`/posts/${encodeURIComponent(postId)}/?include=tags`);
      const existing = existingRes?.posts?.[0];
      if (!existing) return res.status(404).json({ ok: false, error: 'Artículo no encontrado' });

      const internalTag = getEmpresaInternalTag(empId);
      const ownsPost = (existing.tags || []).some((t) => t.slug === internalTag.slug);
      if (!ownsPost) return res.status(403).json({ ok: false, error: 'Este artículo pertenece a otra empresa.' });

      await ghostAdminFetch(`/posts/${encodeURIComponent(postId)}/`, { method: 'DELETE' });
      res.json({ ok: true });
    } catch (err) {
      res.status(err.status || 500).json({ ok: false, error: err.message });
    }
  });

  // ── ADMIN ERP: Subir imagen a Ghost Media ──
  router.post('/admin/upload', async (req, res) => {
    try {
      const { idempresa, filename, mimeType, base64 } = req.body || {};
      const empId = Number(idempresa);
      if (!empId || !base64) {
        return res.status(400).json({ ok: false, error: 'idempresa e imagen son obligatorios' });
      }
      await verifyUserEmpresa(req, empId);

      const cleanBase64 = String(base64).replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(cleanBase64, 'base64');
      const form = new FormData();
      const blob = new Blob([buffer], { type: mimeType || 'image/jpeg' });
      form.append('file', blob, filename || `blog-${empId}-${Date.now()}.jpg`);

      const data = await ghostAdminFetch('/images/upload/', {
        method: 'POST',
        body: form,
      });
      res.json({ ok: true, url: data?.images?.[0]?.url || '' });
    } catch (err) {
      res.status(err.status || 500).json({ ok: false, error: err.message });
    }
  });

  app.use('/api/blog', router);
}
