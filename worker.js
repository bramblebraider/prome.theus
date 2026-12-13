/* THRESHOLD vote counter: Cloudflare Worker (no email).
   Needs ONE setting in Cloudflare: a KV namespace bound with the name VOTES.

   POST /vote     {id, name, side}       -> {L, R, total}   one entry per player (id = the player's own random id; a repeat vote updates it)
   POST /answer   {id, name, q, text, choice}  -> {ok}      a player's answer to a question in the story (choice: "A", "B" or none)
   GET  /answers  (password)             -> {answers}       used by numbers.html
   GET  /stats                           -> {L, R, total}
   GET  /entries  (password)             -> {L, R, total, entries}   used by numbers.html
   POST /forget                          -> {L, R, total}   FORGET ME: removes this visitor's votes and answers
   GET  /moon                            -> current moon phase from the US Naval Observatory almanac */

const PASSWORD = "Password";                 // password for numbers.html
const SALT = "cd1b9b327e66427e249edf73a2174062";   // scrambles visitors' IP addresses; never stored as such
const KEY = "entries", ANS = "answers", VERSION = 3;

export default {
  async fetch(req, env) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type, authorization",
    };
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...cors, "content-type": "application/json" } });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!env.VOTES) return json({ error: "KV binding VOTES is missing" }, 500);
    const url = new URL(req.url);
    const who = async () => hash((req.headers.get("CF-Connecting-IP") || "") + SALT);
    const cleanId = v => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 24);
    const cleanName = v => String(v || "").toUpperCase().replace(/[^A-Z0-9 ._-]/g, "").trim().slice(0, 12) || "NAMELESS";

    if (url.pathname === "/stats" && req.method === "GET") return json(stats(await load(env)));
    if (url.pathname === "/moon" && req.method === "GET") return json(await moon(env));

    if (url.pathname === "/vote" && req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }
      const side = body.side === "L" || body.side === "R" ? body.side : null;
      if (!side) return json({ error: "side must be L or R" }, 400);
      const name = cleanName(body.name), cid = cleanId(body.id);
      const id = await who(), entries = await load(env);
      // one entry per player: by the player's own id when sent (so people sharing a connection stay separate)
      const entry = cid ? entries.find(e => e.cid === cid) : entries.find(e => e.who === id && !e.cid);
      if (entry) { entry.side = side; entry.name = name; entry.updated = new Date().toISOString(); }
      else entries.push({ n: entries.length + 1, name, side, time: new Date().toISOString(), who: id, cid });
      await env.VOTES.put(KEY, JSON.stringify(entries));
      return json(stats(entries));
    }

    if (url.pathname === "/answer" && req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }
      const text = String(body.text || "").replace(/\s+/g, " ").trim().slice(0, 500);
      if (!text) return json({ error: "empty" }, 400);
      const answers = await load(env, ANS);
      answers.push({ n: answers.length + 1, name: cleanName(body.name), q: String(body.q || "").slice(0, 120), text,
                     choice: body.choice === "A" || body.choice === "B" ? body.choice : "",
                     time: new Date().toISOString(), who: await who(), cid: cleanId(body.id) });
      await env.VOTES.put(ANS, JSON.stringify(answers.slice(-5000)));
      return json({ ok: true });
    }

    if (url.pathname === "/forget" && req.method === "POST") {
      const id = await who(), entries = (await load(env)).filter(e => e.who !== id);
      await env.VOTES.put(KEY, JSON.stringify(entries));
      await env.VOTES.put(ANS, JSON.stringify((await load(env, ANS)).filter(a => a.who !== id)));
      return json(stats(entries));
    }

    if (url.pathname === "/answers" && req.method === "GET") {
      const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      if (auth !== (env.NUMBERS_PASSWORD || PASSWORD)) return json({ error: "wrong password" }, 401);
      return json({ answers: (await load(env, ANS)).map(({ who, cid, ...a }) => a) });
    }

    if (url.pathname === "/entries" && req.method === "GET") {
      const auth = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      if (auth !== (env.NUMBERS_PASSWORD || PASSWORD)) return json({ error: "wrong password" }, 401);
      const entries = await load(env);
      return json({ ...stats(entries), entries: entries.map(({ who, cid, ...e }) => e) });
    }
    return json({ ok: true, version: VERSION, hint: "try /stats" });
  },
};

async function load(env, key = KEY) { try { return JSON.parse(await env.VOTES.get(key) || "[]"); } catch { return []; } }
function stats(entries) { const L = entries.filter(e => e.side === "L").length; return { L, R: entries.length - L, total: entries.length }; }
async function hash(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].slice(0, 12).map(b => b.toString(16).padStart(2, "0")).join("");
}

// Moon phase from the USNO almanac: position between the last and next new moon. Phase list cached a day in KV.
async function moon(env) {
  const now = Date.now(), day = new Date(now - 35 * 864e5).toISOString().slice(0, 10), key = "moon:" + day;
  let list = null;
  try { list = JSON.parse(await env.VOTES.get(key) || "null"); } catch {}
  if (!list) {
    const r = await fetch(`https://aa.usno.navy.mil/api/moon/phases/date?date=${day}&nump=12`);
    if (!r.ok) return { error: "almanac unavailable" };
    list = (await r.json()).phasedata.map(d => ({ phase: d.phase, t: Date.UTC(d.year, d.month - 1, d.day, ...d.time.split(":").map(Number)) }));
    await env.VOTES.put(key, JSON.stringify(list), { expirationTtl: 86400 });
  }
  const news = list.filter(d => d.phase === "New Moon").map(d => d.t);
  const last = Math.max(...news.filter(t => t <= now)), next = Math.min(...news.filter(t => t > now));
  if (!isFinite(last) || !isFinite(next)) return { error: "almanac range" };
  const p = (now - last) / (next - last), lit = (1 - Math.cos(2 * Math.PI * p)) / 2;
  const near = list.find(d => Math.abs(d.t - now) < 864e5);                       // within a day of a principal phase
  const name = near ? near.phase.toUpperCase()
    : p < .25 ? "WAXING CRESCENT" : p < .5 ? "WAXING GIBBOUS" : p < .75 ? "WANING GIBBOUS" : "WANING CRESCENT";
  return { p, lit, name, source: "USNO" };
}

let boardReady = false;
async function boardTable(env) {
  if (boardReady) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS strokes (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, data TEXT)").run();
  boardReady = true;
}
