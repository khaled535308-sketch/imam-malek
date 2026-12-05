/* =====================================================================
   supabase.js — طبقة الاتصال والمزامنة مع Supabase
   يُستخدم كـ ES Module: import { ... } from './supabase.js'
   ===================================================================== */

// ====== إعدادات المشروع ======
export const SUPABASE_URL = "https://lpqrtxpkamtottnnfgio.supabase.co";
export const SUPABASE_KEY = "sb_publishable_gZwAzdeqS7sBNk-M1N3n2w_gbKn7n-8";

export const CLOUD = !!(SUPABASE_URL && SUPABASE_KEY);

// ====== مراجع داخلية ======
let sb = null;
let cloudReady = !CLOUD;
let cloudFail = "";
let base = {};
let pend = 0;
let resync = false;
let wq = Promise.resolve();
let lastWrite = {};

// أهداف يُحقنها التطبيق الرئيسي (لأن الدوال تحتاج DB و save و render)
let _hooks = {
  getDB: () => ({}),
  setDB: () => {},
  getBase: () => base,
  setBase: (b) => { base = b; },
  save: () => {},
  render: () => {},
  scheduleRender: () => {},
  fresh: () => ({}),
  restoreSession: () => {},
  uid: () => Math.random().toString(36).slice(2, 11),
  toast: () => {},
  ensureIds: () => {},
};

export function bindHooks(h) {
  _hooks = { ..._hooks, ...h };
}

// ====== أدوات مساعدة عامة ======
export const clone = (x) =>
  x === undefined ? undefined : JSON.parse(JSON.stringify(x));
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
export const idArr = (a) => Array.isArray(a) && a.every((x) => isObj(x) && x.id !== undefined);

// ====== دمج ثلاثي (base / local / remote) ======
export function merge(b, l, r) {
  if (same(b, l)) return r;
  if (same(b, r)) return l;
  if (same(l, r)) return l;
  if (typeof b === "number" && typeof l === "number" && typeof r === "number")
    return Math.round((r + (l - b)) * 100) / 100;
  if (idArr(l) && idArr(r) && (b === undefined || idArr(b))) {
    const bm = new Map((b || []).map((x) => [x.id, x]));
    const lm = new Map(l.map((x) => [x.id, x]));
    const out = new Map(r.map((x) => [x.id, x]));
    lm.forEach((v, id) => {
      if (!bm.has(id)) out.set(id, out.has(id) ? merge(undefined, v, out.get(id)) : v);
      else if (!same(bm.get(id), v) && out.has(id))
        out.set(id, merge(bm.get(id), v, out.get(id)));
    });
    bm.forEach((v, id) => { if (!lm.has(id)) out.delete(id); });
    return [...out.values()];
  }
  if (isObj(l) && isObj(r)) {
    const bb = isObj(b) ? b : {};
    const o = {};
    new Set([...Object.keys(l), ...Object.keys(r), ...Object.keys(bb)]).forEach((k) => {
      const v = merge(bb[k], l[k], r[k]);
      if (v !== undefined) o[k] = v;
    });
    return o;
  }
  return l;
}

// ====== تهيئة العميل ======
export function initClient() {
  if (!CLOUD) return { ok: false, reason: "لم تُضبط بيانات Supabase" };
  if (!window.supabase)
    return { ok: false, reason: "تعذر تحميل مكتبة Supabase (تحقق من الإنترنت)" };
  sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: false },
  });
  return { ok: true };
}

export function isReady() { return cloudReady; }
export function getFail() { return cloudFail; }
export function getClient() { return sb; }

// ====== أخطاء ======
export function cloudErr(e) {
  console.error(e);
  _hooks.toast("تعذر الاتصال بالقاعدة المشتركة — تحقق من الإنترنت", "e");
}

// ====== رفع المرفقات ======
export async function uploadAtt(file) {
  const ext = (file.name.match(/\.[A-Za-z0-9]{1,8}$/) || [""])[0];
  const path = _hooks.uid() + _hooks.uid() + ext;
  const { error } = await sb.storage
    .from("attachments")
    .upload(path, file, { contentType: file.type || "application/octet-stream" });
  if (error) throw error;
  return sb.storage.from("attachments").getPublicUrl(path).data.publicUrl;
}

// ====== حفظ سحابي ======
export function cloudSave() {
  if (!CLOUD || !cloudReady || !sb) return;
  const DB = _hooks.getDB();
  const baseNow = _hooks.getBase();
  const keys = () =>
    [...new Set([...Object.keys(DB), ...Object.keys(baseNow)])].filter(
      (k) => !same(DB[k], baseNow[k])
    );
  if (!keys().length) return;

  pend++;
  wq = wq
    .then(async () => {
      for (const k of keys()) {
        for (let i = 0; i < 10; i++) {
          const snap = clone(_hooks.getDB()[k]);
          const { data, error } = await sb
            .from("kv")
            .select("value,version")
            .eq("key", k)
            .maybeSingle();
          if (error) { cloudErr(error); break; }
          const remote = data ? data.value : undefined;
          const merged = remote === undefined ? snap : merge(_hooks.getBase()[k], snap, remote);
          let ok = false;
          lastWrite[k] = JSON.stringify(merged);
          if (merged === undefined) {
            if (!data) ok = true;
            else {
              const r = await sb.from("kv").delete().eq("key", k).eq("version", data.version).select("key");
              if (r.error) { cloudErr(r.error); break; }
              ok = r.data.length > 0;
            }
          } else if (!data) {
            const r = await sb.from("kv").insert({ key: k, value: merged, version: 1 });
            if (r.error && r.error.code !== "23505") { cloudErr(r.error); break; }
            ok = !r.error;
          } else {
            const r = await sb.from("kv")
              .update({ value: merged, version: data.version + 1, updated_at: new Date().toISOString() })
              .eq("key", k).eq("version", data.version).select("key");
            if (r.error) { cloudErr(r.error); break; }
            ok = r.data.length > 0;
          }
          if (!ok) { await new Promise((r) => setTimeout(r, 20 + Math.random() * 80)); continue; }
          const DB2 = _hooks.getDB();
          const base2 = _hooks.getBase();
          if (merged === undefined) {
            delete base2[k]; delete DB2[k]; delete lastWrite[k];
          } else {
            const cur = DB2[k];
            DB2[k] = same(cur, snap) ? merged : merge(snap, cur, merged);
            base2[k] = clone(merged);
          }
          _hooks.setDB(DB2); _hooks.setBase(base2);
          break;
        }
      }
    })
    .catch(cloudErr)
    .finally(() => {
      pend--;
      _hooks.scheduleRender();
      if (!pend && resync) { resync = false; cloudLoadAll(); }
    });
}

// ====== تطبيق تعديل قادم من السيرفر ======
function applyRemote(k, v) {
  const DB = _hooks.getDB();
  const baseNow = _hooks.getBase();
  if (same(v, baseNow[k])) return false;
  const m = v === undefined ? undefined : merge(baseNow[k], DB[k], v);
  if (m === undefined) delete DB[k]; else DB[k] = m;
  if (v === undefined) delete baseNow[k]; else baseNow[k] = clone(v);
  _hooks.setDB(DB); _hooks.setBase(baseNow);
  return true;
}

// ====== تحميل كامل ======
export async function cloudLoadAll() {
  if (!sb) return;
  const { data, error } = await sb.from("kv").select("key,value");
  if (error) return cloudErr(error);
  let ch = false;
  data.forEach((r) => { if (applyRemote(r.key, r.value)) ch = true; });
  if (ch) _hooks.scheduleRender();
}

// ====== استقبال Realtime ======
function onKv(p) {
  const k = (p.new && p.new.key) || (p.old && p.old.key);
  if (!k) return;
  const v = p.eventType === "DELETE" ? undefined : p.new.value;
  if (v !== undefined && JSON.stringify(v) === lastWrite[k]) return;
  if (pend > 0) { resync = true; return; }
  if (applyRemote(k, v)) _hooks.scheduleRender();
}

// ====== إقلاع السحابة ======
export async function cloudBoot() {
  if (!sb) { _hooks.render(); return; }
  try {
    let r = await sb.from("kv").select("key,value");
    if (r.error) throw r.error;
    if (!r.data.length) {
      const seed = _hooks.fresh();
      const w = await sb.from("kv").upsert(
        Object.entries(seed).map(([key, value]) => ({ key, value })),
        { onConflict: "key", ignoreDuplicates: true }
      );
      if (w.error) throw w.error;
      r = await sb.from("kv").select("key,value");
      if (r.error) throw r.error;
    }
    const newDB = _hooks.fresh();
    r.data.forEach((x) => { newDB[x.key] = x.value; });
    _hooks.setDB(newDB);
    _hooks.ensureIds();
    _hooks.setBase(clone(_hooks.getDB()));

    sb.channel("kv-sync")
      .on("postgres_changes", { event: "*", schema: "public", table: "kv" }, onKv)
      .subscribe();

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && cloudReady && !pend) cloudLoadAll();
    });

    cloudReady = true;
    cloudFail = "";
    _hooks.restoreSession();
    _hooks.render();
    cloudSave();
  } catch (e) {
    console.error(e);
    cloudFail = "تعذر الاتصال بالقاعدة المشتركة: " + (e.message || e);
    _hooks.render();
  }
}

// ====== التحقق من رمز المعلم ======
export async function checkTeacher(code) {
  if (!sb) return false;
  const r = await sb.rpc("check_teacher", { code });
  return r.data === true;
}
