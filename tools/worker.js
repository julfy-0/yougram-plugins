// YouGram Plugins: сайт + приём плагинов с входом через GitHub.
//
// Маршруты:
//   GET  /api/auth/login     -> редирект на GitHub OAuth
//   GET  /api/auth/callback  -> обмен кода на профиль, выдача подписанной cookie-сессии
//   POST /api/auth/logout    -> выход
//   GET  /api/me             -> {user, admin, owned: [id плагинов, которые можно обновлять]}
//   GET  /api/ratings, GET|POST|DELETE /api/reviews, GET|POST|DELETE /api/reports -> отзывы и жалобы (KV FEEDBACK)
//   POST /api/publish        -> новый плагин или обновление; файл уходит ЧЕРНОВИКОМ релиза в GitHub
//   POST /api/publish-music  -> новый трек (обязательно указан автор); аудио уходит ЧЕРНОВИКОМ релиза, build_index.py собирает music.json
//   GET  /api/my             -> личный кабинет: свои треки (включая черновики), плагины и заявки на проверке (?all=1 для админа)
//   POST /api/music-edit     -> правка своего трека: название, автор, альбом, лицензия, обложка (файл, ссылка или убрать)
//   POST /api/music-delete   -> удаление своего трека (релиз удаляется, после пересборки трек исчезает из каталога)
// Всё остальное отдаёт статика из site/ (binding ASSETS).
//
// Секреты/переменные (Cloudflare -> Settings -> Variables and Secrets, в репозиторий не класть):
//   GITHUB_TOKEN     секрет: токен с правом создавать релизы в REPO (Contents: write)
//   GH_CLIENT_SECRET секрет: Client secret из GitHub OAuth App
//   SESSION_SECRET   секрет: любая длинная случайная строка (подпись cookie)
//   GH_CLIENT_ID     переменная: Client ID из GitHub OAuth App
//   REPO             переменная: owner/name репозитория каталога
//   ADMINS           переменная: GitHub-логины через запятую (могут обновлять любые плагины)
//   TRUSTED          переменная: логины доверенных разработчиков через запятую (их плагины публикуются сразу)
//   AUTO_APPROVE     переменная: off | updates | all, режим для всех остальных
//
// Черновики не попадают в каталог (tools/build_index.py их пропускает), пока владелец не нажмёт Publish.
// Владельца плагина определяет build_index.py по метке в тексте релиза, её ставит только этот воркер.

const MAX_SIZE = 32 * 1024 * 1024; // воркер держит файл в памяти (лимит 128 МБ), поэтому ниже, чем 64 МБ приложения
const MAX_FILES = 200;
const MAX_MANIFEST = 256 * 1024;
const SESSION_DAYS = 30;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const VER_RE = /^[A-Za-z0-9._-]{1,40}$/;
const UA = "yougram-plugin-store";

const enc = new TextEncoder();

const json = (obj, status = 200, extra) => {
  const h = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  if (extra) for (const [k, v] of extra) h.append(k, v);
  return new Response(JSON.stringify(obj), { status, headers: h });
};

const redirect = (to, cookies = []) => {
  const h = new Headers({ Location: to, "cache-control": "no-store" });
  for (const c of cookies) h.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers: h });
};

// ---------- cookie-сессия: base64url(json).base64url(HMAC-SHA256) ----------

const b64u = {
  enc(bytes) {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  dec(str) {
    const s = str.replace(/-/g, "+").replace(/_/g, "/");
    return Uint8Array.from(atob(s + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
  },
};

const hmacKey = (secret) =>
  crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

async function signSession(env, payload) {
  const p = b64u.enc(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env.SESSION_SECRET), enc.encode(p));
  return `${p}.${b64u.enc(new Uint8Array(sig))}`;
}

function getCookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

const setCookie = (name, value, maxAge) =>
  `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function readSession(request, env) {
  if (!env.SESSION_SECRET) return null;
  const raw = getCookie(request, "yg_session");
  const [p, sig] = raw.split(".");
  if (!p || !sig) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env.SESSION_SECRET), b64u.dec(sig), enc.encode(p));
    if (!ok) return null;
    const s = JSON.parse(new TextDecoder().decode(b64u.dec(p)));
    if (!s || !Number.isInteger(s.uid) || typeof s.login !== "string" || !(s.exp > Date.now() / 1000)) return null;
    return s;
  } catch {
    return null;
  }
}

const isAdmin = (env, user) =>
  (env.ADMINS || "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .includes(user.login.toLowerCase());

// ---------- вход через GitHub ----------

function authConfigured(env) {
  return Boolean(env.GH_CLIENT_ID && env.GH_CLIENT_SECRET && env.SESSION_SECRET);
}

function login(url, env) {
  if (!authConfigured(env)) {
    const missing = ["GH_CLIENT_ID", "GH_CLIENT_SECRET", "SESSION_SECRET"].filter((k) => !env[k]);
    return json({ error: "Вход через GitHub не настроен", missing }, 500);
  }
  const state = b64u.enc(crypto.getRandomValues(new Uint8Array(24)));
  const q = new URLSearchParams({
    client_id: env.GH_CLIENT_ID,
    redirect_uri: `${url.origin}/api/auth/callback`,
    state,
  });
  return redirect(`https://github.com/login/oauth/authorize?${q}`, [setCookie("yg_state", state, 600)]);
}

async function callback(request, url, env, ctx) {
  const clearState = setCookie("yg_state", "", 0);
  const fail = () => redirect("/?auth=error", [clearState]);
  if (!authConfigured(env)) return fail();

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const saved = getCookie(request, "yg_state");
  if (!code || !state || !saved || state !== saved) return fail();

  const tokRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({
      client_id: env.GH_CLIENT_ID,
      client_secret: env.GH_CLIENT_SECRET,
      code,
      redirect_uri: `${url.origin}/api/auth/callback`,
    }),
  }).catch(() => null);
  const tok = tokRes && (await tokRes.json().catch(() => ({})));
  if (!tok || !tok.access_token) return fail();

  const meRes = await fetch("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${tok.access_token}`, Accept: "application/vnd.github+json", "User-Agent": UA },
  }).catch(() => null);
  const me = meRes && meRes.ok ? await meRes.json().catch(() => null) : null;

  // Токен нужен был только чтобы узнать, кто пришёл. Отзываем его, чтобы он нигде не лежал.
  const revoke = fetch(`https://api.github.com/applications/${env.GH_CLIENT_ID}/token`, {
    method: "DELETE",
    headers: {
      Authorization: `Basic ${btoa(`${env.GH_CLIENT_ID}:${env.GH_CLIENT_SECRET}`)}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": UA,
    },
    body: JSON.stringify({ access_token: tok.access_token }),
  }).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(revoke);

  if (!me || !Number.isInteger(me.id) || typeof me.login !== "string") return fail();
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const session = await signSession(env, { uid: me.id, login: me.login, avatar: String(me.avatar_url || ""), exp });
  return redirect("/", [setCookie("yg_session", session, SESSION_DAYS * 86400), clearState]);
}

// ---------- каталог (из статики сайта) ----------

async function catalog(env, request) {
  const get = async (path) => {
    const r = await env.ASSETS.fetch(new Request(new URL(path, request.url)));
    return r.ok ? r.json().catch(() => null) : null;
  };
  const index = await get("/index.json");
  const owners = (await get("/owners.json")) || {};
  return { plugins: index && Array.isArray(index.plugins) ? index.plugins : null, owners };
}

const canUpdate = (env, user, owners, id) => isAdmin(env, user) || (owners[id] && owners[id].id === user.uid);

async function me(request, env) {
  const user = await readSession(request, env);
  if (!user) return json({ user: null });
  const { plugins, owners } = await catalog(env, request);
  const owned = (plugins || []).filter((p) => canUpdate(env, user, owners, p.id)).map((p) => p.id);
  return json({ user: { login: user.login, avatar: user.avatar }, admin: isAdmin(env, user), owned });
}

// ---------- чтение manifest.json из zip без распаковки всего файла ----------

async function readZip(buf) {
  const u8 = new Uint8Array(buf);
  const v = new DataView(buf);
  const bad = () => new Error("Файл не похож на пакет .ygplugin (повреждённый zip)");
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 22 - 65535); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad();
  const total = v.getUint16(eocd + 10, true);
  const cdSize = v.getUint32(eocd + 12, true);
  const cdOff = v.getUint32(eocd + 16, true);
  if (total === 0xffff || cdOff === 0xffffffff) throw new Error("Zip64 не поддерживается");
  if (cdOff + cdSize > eocd) throw bad();

  const dec = new TextDecoder();
  const files = new Map();
  let p = cdOff;
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.byteLength || v.getUint32(p, true) !== 0x02014b50) throw bad();
    const nl = v.getUint16(p + 28, true);
    const el = v.getUint16(p + 30, true);
    const cl = v.getUint16(p + 32, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nl)).replace(/\\/g, "/");
    if (!name.endsWith("/")) {
      files.set(name, {
        flags: v.getUint16(p + 8, true),
        method: v.getUint16(p + 10, true),
        csize: v.getUint32(p + 20, true),
        usize: v.getUint32(p + 24, true),
        lho: v.getUint32(p + 42, true),
      });
    }
    p += 46 + nl + el + cl;
  }

  async function read(name, max) {
    const f = files.get(name);
    if (!f) throw new Error(`В пакете нет ${name}`);
    if (f.flags & 1) throw new Error(`${name} зашифрован`);
    if (f.usize > max || f.csize > max) throw new Error(`${name} слишком большой`);
    const o = f.lho;
    if (o + 30 > buf.byteLength || v.getUint32(o, true) !== 0x04034b50) throw bad();
    const start = o + 30 + v.getUint16(o + 26, true) + v.getUint16(o + 28, true);
    if (start + f.csize > buf.byteLength) throw bad();
    const raw = u8.subarray(start, start + f.csize);
    if (f.method === 0) return raw;
    if (f.method !== 8) throw new Error("Неподдерживаемое сжатие в архиве");
    const reader = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const chunks = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) {
        await reader.cancel();
        throw new Error(`${name} слишком большой`);
      }
      chunks.push(value);
    }
    const out = new Uint8Array(n);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }
  return { files, read };
}

// Те же проверки, что в tools/build_index.py, чтобы автор узнал об ошибке сразу, а не при одобрении.
async function readManifest(buf) {
  const zip = await readZip(buf);
  const names = [...zip.files.keys()];
  if (names.length > MAX_FILES) throw new Error(`В пакете больше ${MAX_FILES} файлов`);
  for (const n of names) {
    if (n.startsWith("/") || n.split("/").includes("..")) throw new Error("Небезопасный путь в архиве");
  }
  if (!zip.files.has("manifest.json")) throw new Error("Нет manifest.json в корне пакета");
  let m;
  try {
    m = JSON.parse(new TextDecoder().decode(await zip.read("manifest.json", MAX_MANIFEST)));
  } catch (e) {
    throw new Error(e instanceof SyntaxError ? "manifest.json не читается (неверный JSON)" : e.message);
  }
  if (!m || typeof m !== "object") throw new Error("manifest.json должен быть объектом");
  if (!ID_RE.test(String(m.id || ""))) throw new Error("В manifest.json недопустимый id");
  if (!VER_RE.test(String(m.version || ""))) throw new Error("В manifest.json недопустимая version");
  if (typeof m.name !== "string" || !m.name.trim() || m.name.length > 120) throw new Error("В manifest.json недопустимое name");
  {
    const mm = /^(\d{1,3})\.(\d{1,3})$/.exec(String(m.api));
    if (!mm || +mm[1] < 2 || (+mm[1] === 2 && +mm[2] < 1)) throw new Error(`API ${JSON.stringify(m.api)} не поддерживается (нужен формат MAJOR.MINOR, 2.1 или новее)`);
  }
  const entry = String(m.entry || "libplugin.so");
  const esc = entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!names.some((n) => new RegExp(`^lib/[^/]+/${esc}$`).test(n))) throw new Error(`В пакете нет lib/<abi>/${entry}`);
  return m;
}

// Сравнение версий как в build_index.py (vkey).
function vkey(v) {
  const k = String(v).split(/[.-]/).map((x) => (/^\d+$/.test(x) ? parseInt(x, 10) : 0));
  while (k.length < 8) k.push(0);
  return k;
}
function cmpVersion(a, b) {
  const x = vkey(a), y = vkey(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1;
  }
  return 0;
}

// ---------- приём плагина ----------

// Без управляющих символов (кроме переводов строки); «@» ломаем, чтобы текст не пинговал людей на GitHub.
const cleanText = (v, max) =>
  String(v == null ? "" : v)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ")
    .replace(/@/g, "@\u200b")
    .trim()
    .slice(0, max);
const cleanLine = (v, max) => cleanText(v, max).replace(/\n+/g, " ");

const list = (v) => (v || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

// Тело запроса: [JSON с полями формы][файл .ygplugin]. Длина JSON в заголовке X-Meta-Len.
// Так длинные тексты не упираются в лимит размера заголовков.
function splitBody(buf, metaLen) {
  if (!Number.isInteger(metaLen) || metaLen < 2 || metaLen > 64 * 1024 || metaLen >= buf.byteLength) {
    throw new Error("Некорректный запрос");
  }
  let meta;
  try {
    meta = JSON.parse(new TextDecoder().decode(buf.slice(0, metaLen)));
  } catch {
    throw new Error("Некорректный запрос");
  }
  if (!meta || typeof meta !== "object") throw new Error("Некорректный запрос");
  return { meta, file: buf.slice(metaLen) };
}

// Режим публикации без ручной проверки: AUTO_APPROVE = off | updates | all (по умолчанию off).
async function accountAgeDays(env, login, ghHeaders) {
  const r = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, { headers: ghHeaders }).catch(() => null);
  if (!r || !r.ok) return 0;
  const u = await r.json().catch(() => null);
  const t = u && Date.parse(u.created_at);
  return t ? (Date.now() - t) / 86400000 : 0;
}

async function publish(request, url, env) {
  const user = await readSession(request, env);
  if (!user) return json({ error: "Войдите через GitHub, чтобы отправить плагин", login: true }, 401);
  if (list(env.BANNED).includes(user.login.toLowerCase())) return json({ error: "Публикация для этого аккаунта закрыта" }, 403);

  // Защита от CSRF: запрос должен прийти с нашего же сайта.
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return json({ error: "Запрос с чужого сайта" }, 403);
  if (!env.GITHUB_TOKEN || !env.REPO) return json({ error: "Сервер не настроен" }, 500);

  const size = Number(request.headers.get("content-length"));
  const metaLen = Number(request.headers.get("x-meta-len"));
  if (!Number.isFinite(size) || size < 100) return json({ error: "Файл пустой или повреждён" }, 400);
  if (size > MAX_SIZE + 64 * 1024) return json({ error: "Через сайт можно отправить файл до 32 МБ" }, 413);
  if (!request.body) return json({ error: "Нет файла" }, 400);

  const whole = await request.arrayBuffer();
  if (whole.byteLength !== size) return json({ error: "Файл получен не полностью, попробуйте ещё раз" }, 400);
  let parts;
  try {
    parts = splitBody(whole, metaLen);
  } catch (e) {
    return json({ error: e.message }, 400);
  }
  const { meta: f, file: buf } = parts;
  if (buf.byteLength < 100) return json({ error: "Файл пустой или повреждён" }, 400);
  if (buf.byteLength > MAX_SIZE) return json({ error: "Через сайт можно отправить файл до 32 МБ" }, 413);

  let m;
  try {
    m = await readManifest(buf);
  } catch (e) {
    return json({ error: e.message }, 400);
  }
  const expectedId = cleanLine(f.pluginId, 120);
  if (expectedId && expectedId !== m.id) {
    return json({ error: `В файле плагин «${m.id}», а вы обновляете «${expectedId}»` }, 400);
  }
  const version = cleanLine(f.version, 40);
  if (version !== String(m.version)) {
    return json({ error: `В форме версия «${version}», а в manifest.json «${m.version}». Поправьте manifest.json и пересоберите пакет` }, 400);
  }

  const { plugins, owners } = await catalog(env, request);
  if (!plugins) return json({ error: "Каталог сейчас недоступен, попробуйте позже" }, 503);
  const existing = plugins.find((p) => p.id === m.id);
  const kind = existing ? "update" : "new";
  const notes = cleanText(f.notes, 1000);

  const marker = { uid: user.uid, login: user.login, kind, id: m.id };
  if (existing) {
    if (!canUpdate(env, user, owners, m.id)) {
      return json({ error: `Плагин «${m.id}» уже есть в каталоге и принадлежит другому автору` }, 403);
    }
    if (cmpVersion(m.version, existing.version) <= 0) {
      return json({ error: `Версия ${m.version} не новее текущей (${existing.version}). Поднимите version в manifest.json` }, 400);
    }
    if (notes.length < 10) return json({ error: "Опишите, что изменилось (минимум 10 символов)" }, 400);
  } else {
    const name = cleanLine(f.name, 60);
    const category = cleanLine(f.category, 40);
    const desc = cleanText(f.description, 500);
    const contact = cleanLine(f.contact, 100);
    let site = cleanLine(f.site, 200);
    if (name.length < 2) return json({ error: "Укажите название плагина" }, 400);
    if (!category) return json({ error: "Выберите категорию" }, 400);
    if (desc.length < 10) return json({ error: "Добавьте описание (минимум 10 символов)" }, 400);
    if (!contact) return json({ error: "Укажите контакт для связи" }, 400);
    if (site) {
      try {
        const u = new URL(site);
        if (u.protocol !== "https:") throw 0;
        site = u.href;
      } catch {
        return json({ error: "Ссылка на сайт или исходники должна начинаться с https://" }, 400);
      }
    }
    Object.assign(marker, { name, category, desc, contact, long: cleanText(f.long, 3500), site });
  }

  const ghHeaders = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": UA,
    "X-GitHub-Api-Version": "2022-11-28",
  };

  // Публиковать сразу или оставить черновиком до ручного одобрения.
  const mode = String(env.AUTO_APPROVE || "off").toLowerCase();
  // Доверенные разработчики (TRUSTED) публикуются сразу при любом режиме и без проверки возраста аккаунта.
  const trusted = isAdmin(env, user) || list(env.TRUSTED).includes(user.login.toLowerCase());
  let auto = trusted || mode === "all" || (mode === "updates" && kind === "update");
  let reason = "";
  if (auto && kind === "new" && !trusted) {
    const minDays = Number(env.MIN_ACCOUNT_DAYS || 0);
    if (minDays > 0 && (await accountAgeDays(env, user.login, ghHeaders)) < minDays) {
      auto = false;
      reason = `Ваш GitHub-аккаунт младше ${minDays} дн., поэтому новый плагин проверят вручную`;
    }
  }

  // «>» и «<» экранируем, чтобы текст формы не мог закрыть HTML-комментарий с меткой.
  const metaJson = JSON.stringify(marker).replace(/>/g, "\\u003e").replace(/</g, "\\u003c");
  const tag = `submission-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const title = `${kind === "update" ? "Обновление" : "Новый плагин"}: ${(marker.name || m.name).trim().slice(0, 60)} ${m.version} (@${user.login})`;

  const created = await fetch(`https://api.github.com/repos/${env.REPO}/releases`, {
    method: "POST",
    headers: { ...ghHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      tag_name: tag,
      name: title,
      // Метку читает build_index.py: владелец и данные карточки. Остальной текст попадает в «Что нового».
      body: `<!-- yg-submit:${metaJson} -->\n${notes}`,
      draft: true,
      prerelease: false,
      make_latest: "false",
    }),
  });
  if (!created.ok) {
    const detail = (await created.text().catch(() => "")).slice(0, 200);
    return json({ error: `Не удалось создать заявку (GitHub ${created.status}): ${detail}` }, 502);
  }
  const release = await created.json();

  const rel = `https://api.github.com/repos/${env.REPO}/releases/${release.id}`;
  const assetName = `${m.id}-${m.version}.ygplugin`;
  const upload = await fetch(
    `https://uploads.github.com/repos/${env.REPO}/releases/${release.id}/assets?name=${encodeURIComponent(assetName)}`,
    { method: "POST", headers: { ...ghHeaders, "Content-Type": "application/octet-stream" }, body: buf },
  );
  if (!upload.ok) {
    await fetch(rel, { method: "DELETE", headers: ghHeaders });
    return json({ error: `Не удалось загрузить файл (GitHub ${upload.status})` }, 502);
  }

  // Публикуем только после загрузки файла: событие release.published запускает сборку каталога.
  let published = false;
  if (auto) {
    const pub = await fetch(rel, {
      method: "PATCH",
      headers: { ...ghHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ draft: false, make_latest: "false" }),
    });
    published = pub.ok;
    if (!pub.ok) reason = "Файл принят, но сразу опубликовать не вышло: он ждёт ручной проверки";
  }
  return json({ ok: true, kind, id: m.id, name: marker.name || m.name, version: m.version, published, reason });
}

// ---------- приём музыки ----------
// Тот же путь, что у плагинов: аудиофайл уходит черновиком релиза с меткой <!-- yg-music:{...} -->,
// после Publish tools/build_index.py добавляет трек в site/music.json. Автор трека (artist) обязателен.

const MAX_AUDIO = 32 * 1024 * 1024;
const MAX_COVER = 2 * 1024 * 1024;

// Обложка: png, jpg или webp (тоже по содержимому).
function sniffImage(buf) {
  const u = new Uint8Array(buf, 0, Math.min(buf.byteLength, 16));
  const at = (i, str) => [...str].every((ch, k) => u[i + k] === ch.charCodeAt(0));
  if (u[0] === 0x89 && at(1, "PNG")) return "png";
  if (u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return "jpg";
  if (at(0, "RIFF") && at(8, "WEBP")) return "webp";
  return "";
}

// Формат определяем по содержимому, а не по имени файла.
function sniffAudio(buf) {
  const u = new Uint8Array(buf, 0, Math.min(buf.byteLength, 16));
  const at = (i, str) => [...str].every((c, k) => u[i + k] === c.charCodeAt(0));
  if (at(0, "ID3") || (u[0] === 0xff && (u[1] & 0xe0) === 0xe0)) return "mp3";
  if (at(0, "OggS")) return "ogg";
  if (at(0, "fLaC")) return "flac";
  if (at(0, "RIFF") && at(8, "WAVE")) return "wav";
  if (at(4, "ftyp")) return "m4a";
  return "";
}

async function publishMusic(request, url, env) {
  const user = await readSession(request, env);
  if (!user) return json({ error: "Войдите через GitHub, чтобы добавить музыку", login: true }, 401);
  if (list(env.BANNED).includes(user.login.toLowerCase())) return json({ error: "Публикация для этого аккаунта закрыта" }, 403);

  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return json({ error: "Запрос с чужого сайта" }, 403);
  if (!env.GITHUB_TOKEN || !env.REPO) return json({ error: "Сервер не настроен" }, 500);

  const size = Number(request.headers.get("content-length"));
  const metaLen = Number(request.headers.get("x-meta-len"));
  if (!Number.isFinite(size) || size < 100) return json({ error: "Файл пустой или повреждён" }, 400);
  if (size > MAX_AUDIO + MAX_COVER + 64 * 1024) return json({ error: "Через сайт можно отправить трек до 32 МБ и обложку до 2 МБ" }, 413);
  if (!request.body) return json({ error: "Нет файла" }, 400);
  if (env.FEEDBACK && !isAdmin(env, user) && (await limited(env, request, "mu", 10))) {
    return json({ error: "Слишком много загрузок, попробуйте позже" }, 429);
  }

  const whole = await request.arrayBuffer();
  if (whole.byteLength !== size) return json({ error: "Файл получен не полностью, попробуйте ещё раз" }, 400);
  let parts;
  try {
    parts = splitBody(whole, metaLen);
  } catch (e) {
    return json({ error: e.message }, 400);
  }
  const { meta: f, file: rest } = parts;
  // После JSON идут аудио и, если есть, обложка. Длины приходят в meta.
  const audioLen = Number.isInteger(f.audioLen) ? f.audioLen : rest.byteLength;
  const coverLen = Number.isInteger(f.coverLen) ? f.coverLen : 0;
  if (audioLen < 100 || coverLen < 0 || audioLen + coverLen !== rest.byteLength) return json({ error: "Файл пустой или повреждён" }, 400);
  if (audioLen > MAX_AUDIO) return json({ error: "Через сайт можно отправить трек до 32 МБ" }, 413);
  if (coverLen > MAX_COVER) return json({ error: "Обложка должна быть не больше 2 МБ" }, 413);
  const buf = rest.slice(0, audioLen);
  const coverBuf = coverLen ? rest.slice(audioLen) : null;
  const coverExt = coverBuf ? sniffImage(coverBuf) : "";
  if (coverBuf && !coverExt) return json({ error: "Обложка должна быть картинкой png, jpg или webp" }, 400);

  const format = sniffAudio(buf);
  if (!format) return json({ error: "Это не аудиофайл. Подходят mp3, ogg/opus, flac, wav и m4a" }, 400);

  const title = cleanLine(f.title, 100);
  const artist = cleanLine(f.artist, 100);
  const album = cleanLine(f.album, 100);
  const license = cleanLine(f.license, 80);
  if (title.length < 1) return json({ error: "Укажите название трека" }, 400);
  if (artist.length < 1) return json({ error: "Укажите автора трека: это обязательное поле" }, 400);
  if (!license) return json({ error: "Укажите лицензию или напишите «Моё авторство»" }, 400);
  if (f.rights !== true) return json({ error: "Подтвердите, что у вас есть права на этот трек" }, 400);
  let cover = cleanLine(f.cover, 300);
  if (cover) {
    try {
      const u = new URL(cover);
      if (u.protocol !== "https:") throw 0;
      cover = u.href;
    } catch {
      return json({ error: "Ссылка на обложку должна начинаться с https://" }, 400);
    }
  }
  const dn = Number(f.duration);
  const duration = Number.isFinite(dn) && dn >= 1 && dn <= 36000 ? Math.round(dn) : 0;

  const ghHeaders = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": UA,
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const mode = String(env.AUTO_APPROVE || "off").toLowerCase();
  const trusted = isAdmin(env, user) || list(env.TRUSTED).includes(user.login.toLowerCase());
  let auto = trusted || mode === "all";
  let reason = "";
  if (auto && !trusted) {
    const minDays = Number(env.MIN_ACCOUNT_DAYS || 0);
    if (minDays > 0 && (await accountAgeDays(env, user.login, ghHeaders)) < minDays) {
      auto = false;
      reason = `Ваш GitHub-аккаунт младше ${minDays} дн., поэтому трек проверят вручную`;
    }
  }

  const marker = { uid: user.uid, login: user.login, kind: "music", title, artist, album, license, cover: coverBuf ? "" : cover, duration, format };
  const metaJson = JSON.stringify(marker).replace(/>/g, "\\u003e").replace(/</g, "\\u003c");
  const tag = `music-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;

  const created = await fetch(`https://api.github.com/repos/${env.REPO}/releases`, {
    method: "POST",
    headers: { ...ghHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      tag_name: tag,
      name: `Трек: ${artist.slice(0, 40)} - ${title.slice(0, 50)} (@${user.login})`,
      body: `<!-- yg-music:${metaJson} -->\n`,
      draft: true,
      prerelease: false,
      make_latest: "false",
    }),
  });
  if (!created.ok) {
    const detail = (await created.text().catch(() => "")).slice(0, 200);
    return json({ error: `Не удалось создать заявку (GitHub ${created.status}): ${detail}` }, 502);
  }
  const release = await created.json();
  const rel = `https://api.github.com/repos/${env.REPO}/releases/${release.id}`;

  const upload = await fetch(
    `https://uploads.github.com/repos/${env.REPO}/releases/${release.id}/assets?name=${encodeURIComponent(`${tag}.${format}`)}`,
    { method: "POST", headers: { ...ghHeaders, "Content-Type": "application/octet-stream" }, body: buf },
  );
  if (!upload.ok) {
    await fetch(rel, { method: "DELETE", headers: ghHeaders });
    return json({ error: `Не удалось загрузить файл (GitHub ${upload.status})` }, 502);
  }
  if (coverBuf) {
    const up2 = await fetch(
      `https://uploads.github.com/repos/${env.REPO}/releases/${release.id}/assets?name=${encodeURIComponent(`${tag}-cover.${coverExt}`)}`,
      { method: "POST", headers: { ...ghHeaders, "Content-Type": "application/octet-stream" }, body: coverBuf },
    );
    if (!up2.ok) {
      await fetch(rel, { method: "DELETE", headers: ghHeaders });
      return json({ error: `Не удалось загрузить обложку (GitHub ${up2.status})` }, 502);
    }
  }

  let published = false;
  if (auto) {
    const pub = await fetch(rel, {
      method: "PATCH",
      headers: { ...ghHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ draft: false, make_latest: "false" }),
    });
    published = pub.ok;
    if (!pub.ok) reason = "Файл принят, но сразу опубликовать не вышло: он ждёт ручной проверки";
  }
  return json({ ok: true, title, artist, published, reason });
}

// ---------- личный кабинет и правка треков ----------
// Владелец трека записан в метке релиза <!-- yg-music:{"uid":..} -->. Правка меняет эту метку и обложку релиза,
// а событие release.edited запускает пересборку music.json (см. .github/workflows/build-index.yml).

const MUSIC_MARK = /<!--\s*yg-music:(\{[\s\S]*?\})\s*-->/;
const SUBMIT_MARK = /<!--\s*yg-submit:(\{[\s\S]*?\})\s*-->/;
const COVER_NAME = /-cover(?:-[a-z0-9]+)?\.(png|jpg|webp)$/i;
const AUDIO_NAME = /\.(mp3|ogg|opus|flac|wav|m4a)$/i;

const ghAuth = (env) => ({
  Authorization: `Bearer ${env.GITHUB_TOKEN}`,
  Accept: "application/vnd.github+json",
  "User-Agent": UA,
  "X-GitHub-Api-Version": "2022-11-28",
});

async function listReleases(env) {
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const r = await fetch(`https://api.github.com/repos/${env.REPO}/releases?per_page=100&page=${page}`, { headers: ghAuth(env) });
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    const chunk = await r.json();
    out.push(...chunk);
    if (chunk.length < 100) break;
  }
  return out;
}

function readMarker(body, re) {
  const m = re.exec(body || "");
  if (!m) return null;
  try {
    const o = JSON.parse(m[1]);
    return o && typeof o === "object" ? o : null;
  } catch {
    return null;
  }
}

function trackView(rel, o, user) {
  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const audio = assets.find((a) => AUDIO_NAME.test(a.name));
  const cover = assets
    .filter((a) => COVER_NAME.test(a.name))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  const draft = Boolean(rel.draft);
  const markCover = typeof o.cover === "string" && o.cover.startsWith("https://") ? o.cover : "";
  return {
    tag: rel.tag_name,
    title: String(o.title || ""),
    artist: String(o.artist || ""),
    album: String(o.album || ""),
    license: String(o.license || ""),
    duration: Number.isInteger(o.duration) ? o.duration : 0,
    format: audio ? audio.name.split(".").pop().toLowerCase() : String(o.format || ""),
    draft,
    owner: String(o.login || ""),
    mine: o.uid === user.uid,
    // У черновика ссылки на файлы закрыты авторизацией, поэтому показываем только внешнюю ссылку на обложку.
    cover: draft ? markCover : cover ? cover.browser_download_url : markCover,
    url: draft || !audio ? "" : audio.browser_download_url,
    added: Math.floor(Date.parse(rel.published_at || rel.created_at) / 1000) || 0,
  };
}

async function cabinetGate(request, url, env, write) {
  const user = await readSession(request, env);
  if (!user) return { res: json({ error: "Войдите через GitHub", login: true }, 401) };
  if (write) {
    if (list(env.BANNED).includes(user.login.toLowerCase())) return { res: json({ error: "Действие для этого аккаунта закрыто" }, 403) };
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return { res: json({ error: "Запрос с чужого сайта" }, 403) };
  }
  if (!env.GITHUB_TOKEN || !env.REPO) return { res: json({ error: "Сервер не настроен" }, 500) };
  return { user };
}

async function myArea(request, url, env) {
  const g = await cabinetGate(request, url, env, false);
  if (g.res) return g.res;
  const user = g.user;
  const admin = isAdmin(env, user);
  const all = admin && url.searchParams.get("all") === "1";

  let releases;
  try {
    releases = await listReleases(env);
  } catch (e) {
    return json({ error: `Не удалось получить данные с GitHub (${e.message})` }, 502);
  }

  const tracks = [];
  const pending = [];
  for (const rel of releases) {
    const mu = readMarker(rel.body, MUSIC_MARK);
    if (mu) {
      if (all || mu.uid === user.uid) tracks.push(trackView(rel, mu, user));
      continue;
    }
    const sub = rel.draft ? readMarker(rel.body, SUBMIT_MARK) : null;
    if (sub && (all || sub.uid === user.uid)) {
      pending.push({ tag: rel.tag_name, title: String(rel.name || ""), kind: sub.kind === "update" ? "update" : "new", owner: String(sub.login || "") });
    }
  }
  tracks.sort((a, b) => b.added - a.added);

  const { plugins: catalogPlugins, owners } = await catalog(env, request);
  const plugins = (catalogPlugins || [])
    .filter((p) => (all ? canUpdate(env, user, owners, p.id) : owners[p.id] && owners[p.id].id === user.uid))
    .map((p) => ({ id: p.id, name: p.name, version: p.version, category: p.category, icon: p.icon || "", description: p.description || "" }));

  return json({ user: { login: user.login, avatar: user.avatar }, admin, all, tracks, plugins, pending });
}

// Поля трека те же, что при загрузке (см. publishMusic).
function trackFields(f) {
  const title = cleanLine(f.title, 100);
  const artist = cleanLine(f.artist, 100);
  const album = cleanLine(f.album, 100);
  const license = cleanLine(f.license, 80);
  if (title.length < 1) return { error: "Укажите название трека" };
  if (artist.length < 1) return { error: "Укажите автора трека: это обязательное поле" };
  if (!license) return { error: "Укажите лицензию или напишите «Моё авторство»" };
  return { title, artist, album, license };
}

async function findOwnedMusic(env, user, tag) {
  if (!ID_RE.test(tag)) return { res: json({ error: "Некорректный трек" }, 400) };
  let releases;
  try {
    releases = await listReleases(env);
  } catch (e) {
    return { res: json({ error: `Не удалось получить данные с GitHub (${e.message})` }, 502) };
  }
  const rel = releases.find((r) => r.tag_name === tag);
  const o = rel && readMarker(rel.body, MUSIC_MARK);
  if (!o) return { res: json({ error: "Трек не найден. Править через сайт можно только треки, загруженные через сайт" }, 404) };
  if (!isAdmin(env, user) && o.uid !== user.uid) return { res: json({ error: "Этот трек загрузил другой автор" }, 403) };
  return { rel, o };
}

async function editMusic(request, url, env) {
  const g = await cabinetGate(request, url, env, true);
  if (g.res) return g.res;
  const user = g.user;

  const size = Number(request.headers.get("content-length"));
  const metaLen = Number(request.headers.get("x-meta-len"));
  if (!Number.isFinite(size) || size < 2) return json({ error: "Пустой запрос" }, 400);
  if (size > MAX_COVER + 64 * 1024) return json({ error: "Обложка должна быть не больше 2 МБ" }, 413);
  if (env.FEEDBACK && !isAdmin(env, user) && (await limited(env, request, "me", 30))) {
    return json({ error: "Слишком много запросов, попробуйте позже" }, 429);
  }

  const whole = await request.arrayBuffer();
  if (whole.byteLength !== size) return json({ error: "Файл получен не полностью, попробуйте ещё раз" }, 400);
  if (!Number.isInteger(metaLen) || metaLen < 2 || metaLen > 64 * 1024 || metaLen > whole.byteLength) return json({ error: "Некорректный запрос" }, 400);
  let f;
  try {
    f = JSON.parse(new TextDecoder().decode(whole.slice(0, metaLen)));
  } catch {
    return json({ error: "Некорректный запрос" }, 400);
  }
  if (!f || typeof f !== "object") return json({ error: "Некорректный запрос" }, 400);
  const coverBuf = whole.byteLength > metaLen ? whole.slice(metaLen) : null;

  const fields = trackFields(f);
  if (fields.error) return json({ error: fields.error }, 400);

  const mode = ["keep", "file", "url", "remove"].includes(f.coverMode) ? f.coverMode : "keep";
  let coverExt = "";
  let coverUrl = "";
  if (mode === "file") {
    coverExt = coverBuf ? sniffImage(coverBuf) : "";
    if (!coverExt) return json({ error: "Обложка должна быть картинкой png, jpg или webp" }, 400);
  } else if (mode === "url") {
    try {
      const u = new URL(cleanLine(f.cover, 300));
      if (u.protocol !== "https:") throw 0;
      coverUrl = u.href;
    } catch {
      return json({ error: "Ссылка на обложку должна начинаться с https://" }, 400);
    }
  }

  const found = await findOwnedMusic(env, user, String(f.tag || ""));
  if (found.res) return found.res;
  const { rel, o } = found;
  const tag = rel.tag_name;
  const rest = `https://api.github.com/repos/${env.REPO}`;
  const gh = ghAuth(env);
  const oldCovers = (rel.assets || []).filter((a) => COVER_NAME.test(a.name));
  const dropCovers = () => Promise.all(oldCovers.map((a) => fetch(`${rest}/releases/assets/${a.id}`, { method: "DELETE", headers: gh })));

  let cover = typeof o.cover === "string" ? o.cover : "";
  if (mode === "file") {
    // Новый файл грузим первым, старый удаляем после: при сбое обложка не пропадёт.
    // Имя с меткой времени, чтобы ссылка менялась и приложения не показывали закэшированную старую картинку.
    const name = `${tag}-cover-${Date.now().toString(36)}.${coverExt}`;
    const up = await fetch(`https://uploads.github.com/repos/${env.REPO}/releases/${rel.id}/assets?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { ...gh, "Content-Type": "application/octet-stream" },
      body: coverBuf,
    });
    if (!up.ok) return json({ error: `Не удалось загрузить обложку (GitHub ${up.status})` }, 502);
    await dropCovers();
    cover = "";
  } else if (mode === "url") {
    await dropCovers();
    cover = coverUrl;
  } else if (mode === "remove") {
    await dropCovers();
    cover = "";
  }

  // Поле edited меняет текст релиза, поэтому GitHub всегда присылает событие release.edited и каталог пересобирается.
  const marker = { ...o, ...fields, cover, edited: nowSec() };
  const metaJson = JSON.stringify(marker).replace(/>/g, "\\u003e").replace(/</g, "\\u003c");
  const owner = String(o.login || user.login);
  const patch = await fetch(`${rest}/releases/${rel.id}`, {
    method: "PATCH",
    headers: { ...gh, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: `Трек: ${fields.artist.slice(0, 40)} - ${fields.title.slice(0, 50)} (@${owner})`,
      body: `<!-- yg-music:${metaJson} -->\n`,
    }),
  });
  if (!patch.ok) {
    const detail = (await patch.text().catch(() => "")).slice(0, 200);
    return json({ error: `Не удалось сохранить (GitHub ${patch.status}): ${detail}` }, 502);
  }
  return json({ ok: true, tag, published: !rel.draft, title: fields.title, artist: fields.artist });
}

async function deleteMusic(request, url, env) {
  const g = await cabinetGate(request, url, env, true);
  if (g.res) return g.res;
  const user = g.user;
  const b = await readBody(request);
  if (!b) return json({ error: "Некорректный запрос" }, 400);
  const found = await findOwnedMusic(env, user, String(b.tag || ""));
  if (found.res) return found.res;
  const { rel } = found;
  const gh = ghAuth(env);
  const del = await fetch(`https://api.github.com/repos/${env.REPO}/releases/${rel.id}`, { method: "DELETE", headers: gh });
  if (!del.ok) return json({ error: `Не удалось удалить (GitHub ${del.status})` }, 502);
  // Тег остаётся в репозитории после удаления релиза; убираем его, чтобы не копился мусор. Ошибку игнорируем.
  await fetch(`https://api.github.com/repos/${env.REPO}/git/refs/tags/${encodeURIComponent(rel.tag_name)}`, { method: "DELETE", headers: gh }).catch(() => {});
  return json({ ok: true });
}

// ---------- отзывы и жалобы (Cloudflare KV, привязка FEEDBACK) ----------
// Пользователь приложения анонимен: клиент генерирует случайный device-id, сервер хранит только его хеш.
// Один отзыв и одна жалоба на устройство и плагин (повторная отправка заменяет прежнюю).
// Ключи KV: rv:<plugin> -> {by: {rating,text,name,ts}}, ratings -> {plugin: {sum,count}}, reports -> [жалобы].

const REASONS = {
  malware: "Вредоносный код или слежка",
  scam: "Мошенничество или обман",
  broken: "Не работает или ломает приложение",
  copyright: "Нарушение авторских прав",
  other: "Другое",
};
const MAX_REVIEWS = 300;
const MAX_REPORTS = 500;
const DEV_RE = /^[a-f0-9]{32}$/;

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const devHash = async (device) => (await sha256hex("yg-fb:" + device)).slice(0, 24);
const kvGet = async (env, key, def) => (await env.FEEDBACK.get(key, "json")) ?? def;
const nowSec = () => Math.floor(Date.now() / 1000);

// Не больше max записей в час с одного IP (счётчик живёт в KV 2 часа).
async function limited(env, request, kind, max) {
  const ip = request.headers.get("cf-connecting-ip") || "?";
  const key = `rl:${kind}:${(await sha256hex(ip)).slice(0, 16)}:${Math.floor(Date.now() / 3600000)}`;
  const n = Number(await env.FEEDBACK.get(key)) || 0;
  if (n >= max) return true;
  await env.FEEDBACK.put(key, String(n + 1), { expirationTtl: 7200 });
  return false;
}

async function pluginExists(env, request, id) {
  const { plugins } = await catalog(env, request);
  return Boolean(plugins && plugins.some((p) => p.id === id));
}

async function readBody(request) {
  try {
    const b = await request.json();
    return b && typeof b === "object" ? b : null;
  } catch {
    return null;
  }
}

async function adminUser(request, env) {
  const u = await readSession(request, env);
  return u && isAdmin(env, u) ? u : null;
}

async function saveRating(env, id, map) {
  const all = await kvGet(env, "ratings", {});
  const vals = Object.values(map);
  if (vals.length) all[id] = { sum: vals.reduce((s, r) => s + r.rating, 0), count: vals.length };
  else delete all[id];
  await env.FEEDBACK.put("ratings", JSON.stringify(all));
}

async function getRatings(env) {
  const all = await kvGet(env, "ratings", {});
  const out = {};
  for (const [id, v] of Object.entries(all)) {
    if (v && v.count > 0) out[id] = { avg: Math.round((v.sum / v.count) * 10) / 10, count: v.count };
  }
  return json({ ratings: out });
}

async function getReviews(url, env) {
  const id = url.searchParams.get("id") || "";
  if (!ID_RE.test(id)) return json({ error: "Некорректный id" }, 400);
  const device = url.searchParams.get("device") || "";
  const me = DEV_RE.test(device) ? await devHash(device) : "";
  const map = await kvGet(env, `rv:${id}`, {});
  const reviews = Object.entries(map)
    .sort((a, b) => b[1].ts - a[1].ts)
    .slice(0, 50)
    .map(([by, r]) => ({ by, rating: r.rating, text: r.text, name: r.name, ts: r.ts, mine: by === me }));
  return json({ reviews });
}

async function postReview(request, env) {
  const b = await readBody(request);
  if (!b) return json({ error: "Некорректный запрос" }, 400);
  const id = String(b.plugin || "");
  const device = String(b.device || "");
  const rating = Number(b.rating);
  const text = String(b.text || "").trim().slice(0, 500);
  const name = String(b.name || "").trim().slice(0, 30);
  if (!ID_RE.test(id) || !DEV_RE.test(device) || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    return json({ error: "Некорректные данные отзыва" }, 400);
  }
  if (await limited(env, request, "rv", 20)) return json({ error: "Слишком много запросов, попробуйте позже" }, 429);
  if (!(await pluginExists(env, request, id))) return json({ error: "Такого плагина нет в каталоге" }, 404);

  const by = await devHash(device);
  const key = `rv:${id}`;
  const map = await kvGet(env, key, {});
  map[by] = { rating, text, name, ts: nowSec() };
  const keys = Object.keys(map);
  if (keys.length > MAX_REVIEWS) {
    keys.sort((a, b) => map[a].ts - map[b].ts).slice(0, keys.length - MAX_REVIEWS).forEach((k) => delete map[k]);
  }
  await env.FEEDBACK.put(key, JSON.stringify(map));
  await saveRating(env, id, map);
  return json({ ok: true });
}

// Свой отзыв удаляется по device, любой — админом сайта (cookie-сессия) по by.
async function deleteReview(request, url, env) {
  const id = url.searchParams.get("id") || "";
  if (!ID_RE.test(id)) return json({ error: "Некорректный id" }, 400);
  const device = url.searchParams.get("device") || "";
  let by = "";
  if (DEV_RE.test(device)) by = await devHash(device);
  else if (await adminUser(request, env)) by = url.searchParams.get("by") || "";
  else return json({ error: "Нет доступа" }, 403);
  const key = `rv:${id}`;
  const map = await kvGet(env, key, {});
  if (!map[by]) return json({ error: "Отзыв не найден" }, 404);
  delete map[by];
  await env.FEEDBACK.put(key, JSON.stringify(map));
  await saveRating(env, id, map);
  return json({ ok: true });
}

async function postReport(request, env) {
  const b = await readBody(request);
  if (!b) return json({ error: "Некорректный запрос" }, 400);
  const id = String(b.plugin || "");
  const device = String(b.device || "");
  const reason = String(b.reason || "");
  const text = String(b.text || "").trim().slice(0, 1000);
  if (!ID_RE.test(id) || !DEV_RE.test(device) || !REASONS[reason]) return json({ error: "Некорректные данные жалобы" }, 400);
  if (await limited(env, request, "rp", 10)) return json({ error: "Слишком много запросов, попробуйте позже" }, 429);
  if (!(await pluginExists(env, request, id))) return json({ error: "Такого плагина нет в каталоге" }, 404);

  const by = await devHash(device);
  const list = (await kvGet(env, "reports", [])).filter((r) => !(r.plugin === id && r.by === by));
  list.unshift({ plugin: id, by, reason, text, ts: nowSec() });
  await env.FEEDBACK.put("reports", JSON.stringify(list.slice(0, MAX_REPORTS)));
  return json({ ok: true });
}

// Список жалоб для админов (откройте /api/reports в браузере, где вы вошли на сайте).
async function getReports(request, env) {
  if (!(await adminUser(request, env))) return json({ error: "Нет доступа" }, 403);
  const list = await kvGet(env, "reports", []);
  return json({ count: list.length, reports: list.map((r) => ({ ...r, reason_text: REASONS[r.reason] || r.reason, date: new Date(r.ts * 1000).toISOString() })) });
}

async function dismissReport(request, url, env) {
  if (!(await adminUser(request, env))) return json({ error: "Нет доступа" }, 403);
  const plugin = url.searchParams.get("plugin") || "";
  const by = url.searchParams.get("by") || ""; // пусто = закрыть все жалобы на плагин
  const list = await kvGet(env, "reports", []);
  const rest = list.filter((r) => !(r.plugin === plugin && (!by || r.by === by)));
  await env.FEEDBACK.put("reports", JSON.stringify(rest));
  return json({ ok: true, removed: list.length - rest.length });
}

function feedbackRoute(path, method, request, url, env) {
  const map = [
    ["/api/ratings", "GET", () => getRatings(env)],
    ["/api/reviews", "GET", () => getReviews(url, env)],
    ["/api/reviews", "POST", () => postReview(request, env)],
    ["/api/reviews", "DELETE", () => deleteReview(request, url, env)],
    ["/api/reports", "GET", () => getReports(request, env)],
    ["/api/reports", "POST", () => postReport(request, env)],
    ["/api/reports", "DELETE", () => dismissReport(request, url, env)],
  ];
  if (!map.some(([p]) => p === path)) return null;
  if (!env.FEEDBACK) return json({ error: "Отзывы не настроены: нет привязки KV FEEDBACK" }, 503);
  const hit = map.find(([p, m]) => p === path && m === method);
  return hit ? hit[2]() : json({ error: "Метод не поддерживается" }, 405);
}

// ---------- роутер ----------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!path.startsWith("/api/")) {
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
    }

    const method = request.method;
    if (path === "/api/auth/login" && method === "GET") return login(url, env);
    if (path === "/api/auth/callback" && method === "GET") return callback(request, url, env, ctx);
    if (path === "/api/auth/logout" && method === "POST") {
      return json({ ok: true }, 200, [["Set-Cookie", setCookie("yg_session", "", 0)]]);
    }
    if (path === "/api/me" && method === "GET") return me(request, env);
    if (path === "/api/publish") {
      if (method !== "POST") return json({ error: "Метод не поддерживается" }, 405);
      return publish(request, url, env);
    }
    if (path === "/api/publish-music") {
      if (method !== "POST") return json({ error: "Метод не поддерживается" }, 405);
      return publishMusic(request, url, env);
    }
    if (path === "/api/my") {
      if (method !== "GET") return json({ error: "Метод не поддерживается" }, 405);
      return myArea(request, url, env);
    }
    if (path === "/api/music-edit" || path === "/api/music-delete") {
      if (method !== "POST") return json({ error: "Метод не поддерживается" }, 405);
      return path === "/api/music-edit" ? editMusic(request, url, env) : deleteMusic(request, url, env);
    }
    const fbRes = feedbackRoute(path, method, request, url, env);
    if (fbRes) return fbRes;
    return json({ error: "Не найдено" }, 404);
  },
};