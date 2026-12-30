// Guess the Match — servidor autocontenido (cero dependencias).
// Solo usa módulos built-in de Node.js (http, fs, path, crypto).
//
//   node server.js
//
// Variables de entorno:
//   PORT       Puerto de escucha (por defecto 3000).
//   OWNER_KEY  Clave de la página de estadísticas del propietario (/owner?key=...).
//              Si no se define, se usa una clave de desarrollo que se avisa por consola.
//
// Persistencia: data/games.json — la «base de datos» de ESTA instancia.
// Ahí quedan registradas todas las partidas terminadas jugadas aquí.
"use strict";

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = parseInt(process.env.PORT || "3000", 10);
const OWNER_KEY = process.env.OWNER_KEY || "cambia-esta-clave";
if (!process.env.OWNER_KEY) {
  console.warn(
    "[aviso] OWNER_KEY no está definida: la página /owner usa la clave de desarrollo «cambia-esta-clave». Define OWNER_KEY antes de desplegar."
  );
}

const ROOT = __dirname;
const PUBLIC_DIR = ROOT;
const DATA_DIR = ROOT;
const DB_FILE = path.join(DATA_DIR, "games.json");
const MATCHES = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "matches.json"), "utf8"));
const { TEAMS, COMPETITIONS, YEARS, MATCHES: BANK } = {
  TEAMS: MATCHES.teams,
  COMPETITIONS: MATCHES.competitions,
  YEARS: MATCHES.years,
  MATCHES: MATCHES.matches,
};

// Catálogo Premium (vista previa bloqueada): modo «jugar por equipo» y modo
// «partidos al azar ilimitados». Clubes que el propietario eligió — España:
// los tres grandes; Italia: Inter, Juventus y AC Milan (este último
// reincorporado a petición expresa del propietario el 2026-12-28, dejando sin
// efecto su retirada anterior); Premier League: el «big six»; más Bayern
// Munich y Paris Saint-Germain; y las selecciones principales. Los conteos
// salen del banco real de esta instancia.
const PREMIUM_CLUBS = [
  "Real Madrid",
  "Barcelona",
  "Atlético Madrid",
  "Inter",
  "Juventus",
  "Arsenal",
  "Chelsea",
  "Liverpool",
  "Manchester City",
  "Manchester United",
  "Tottenham Hotspur",
  "AC Milan",
  "Paris Saint-Germain",
  "Bayern Munich",
];
const PREMIUM_NATIONS = ["Spain", "England", "Brazil", "Argentina", "France", "Italy", "Germany"];
function premiumCatalog() {
  const countFor = (name) => BANK.filter((m) => m.home === name || m.away === name).length;
  return {
    clubs: PREMIUM_CLUBS.map((name) => ({ name, matchCount: countFor(name) })),
    nations: PREMIUM_NATIONS.map((name) => ({ name, matchCount: countFor(name) })),
    totalMatches: BANK.length,
  };
}

const MAX_ATTEMPTS = 6;
// Puntuación por asistencia real: acertar con N pistas llena ese % del estadio.
const FILL_PCTS = [100, 85, 70, 55, 40, 25];
function fillPctFor(cluesShown) {
  return FILL_PCTS[Math.min(Math.max(cluesShown, 1), FILL_PCTS.length) - 1];
}
function fansFor(capacity, cluesShown) {
  return Math.round((capacity * fillPctFor(cluesShown)) / 100);
}

// ---------- Persistencia (JSON) ----------
function emptyDb() {
  return { games: [], sessions: {}, replays: {}, premiumInterest: [] };
}
function loadDb() {
  try {
    const raw = fs.readFileSync(DB_FILE, "utf8");
    const db = JSON.parse(raw);
    if (!Array.isArray(db.games)) db.games = [];
    if (!db.sessions) db.sessions = {};
    if (!db.replays) db.replays = {};
    if (!Array.isArray(db.premiumInterest)) db.premiumInterest = [];
    return db;
  } catch {
    return emptyDb();
  }
}
let db = loadDb();
let saveTimer = null;
function saveDb() {
  // Escritura diferida y atómica (tmp + rename) para no bloquear en cada jugada.
  scheduleDbPush();
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = DB_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DB_FILE);
  }, 50);
}
function saveDbNow() {
  scheduleDbPush();
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

// ---------- Lista Premium externa (repo privado de GitHub) ----------
// El disco de Render (plan Free) es efímero y se borra al reiniciar o
// redesplegar, así que la lista de avisos Premium se guarda en un repo
// privado de GitHub mediante su API de Contents, donde sobrevive a todo.
// Variables de entorno: GH_TOKEN (token con Contents read/write solo en ese
// repo), GH_REPO («usuario/repo») y GH_FILE (ruta del JSON en el repo).
// Sin esas variables, la lista vive solo en games.json, como antes.
const GH_TOKEN = process.env.GH_TOKEN || "";
const GH_REPO = process.env.GH_REPO || "";
const GH_FILE = process.env.GH_FILE || "premium-interest.json";
const GH_ON = Boolean(GH_TOKEN && GH_REPO);
let interestCache = null; // null = aún no cargada desde GitHub
let interestSha = null;

function ghRequest(method, path, payload) {
  return new Promise((resolve, reject) => {
    const data = payload ? JSON.stringify(payload) : null;
    const req = https.request(
      {
        hostname: "api.github.com",
        path,
        method,
        headers: {
          Authorization: "Bearer " + GH_TOKEN,
          Accept: "application/vnd.github+json",
          "User-Agent": "guess-the-match-server",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(data
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }
            : {}),
        },
      },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => {
          let json = null;
          try {
            json = buf ? JSON.parse(buf) : null;
          } catch {
            /* respuesta no JSON */
          }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function ghLoadInterest() {
  const r = await ghRequest("GET", `/repos/${GH_REPO}/contents/${GH_FILE}`);
  if (r.status === 200 && r.json && r.json.content) {
    const parsed = JSON.parse(Buffer.from(r.json.content, "base64").toString("utf8"));
    interestCache = Array.isArray(parsed) ? parsed : [];
    interestSha = r.json.sha || null;
  } else if (r.status === 404) {
    interestCache = [];
    interestSha = null;
  } else {
    throw new Error("GitHub GET " + r.status);
  }
  return interestCache;
}

async function ghSaveInterest() {
  const put = () => {
    const payload = {
      message: "Lista Premium: actualización",
      content: Buffer.from(JSON.stringify(interestCache, null, 2), "utf8").toString("base64"),
    };
    if (interestSha) payload.sha = interestSha;
    return ghRequest("PUT", `/repos/${GH_REPO}/contents/${GH_FILE}`, payload);
  };
  let r = await put();
  if (r.status === 409 || r.status === 422) {
    // El archivo cambió por fuera: recargar, fusionar por correo y reintentar.
    const mine = interestCache;
    await ghLoadInterest();
    for (const x of mine) {
      if (!interestCache.some((y) => y.email === x.email)) interestCache.push(x);
    }
    r = await put();
  }
  if (r.status === 200 || r.status === 201) {
    if (r.json && r.json.content && r.json.content.sha) interestSha = r.json.content.sha;
    return true;
  }
  console.error("[premium-interest] GitHub PUT devolvió " + r.status);
  return false;
}

async function addPremiumInterest(email, lang) {
  const entry = { email, at: new Date().toISOString(), lang };
  if (GH_ON) {
    try {
      if (interestCache === null) await ghLoadInterest();
      if (interestCache.some((x) => x.email === email)) return interestCache.length;
      interestCache.push(entry);
      if (await ghSaveInterest()) return interestCache.length;
      throw new Error("no se pudo guardar en GitHub");
    } catch (e) {
      console.error("[premium-interest] GitHub no disponible, guardo en local:", e.message);
    }
  }
  if (!db.premiumInterest.some((x) => x.email === email)) {
    db.premiumInterest.push(entry);
    saveDbNow();
  }
  return db.premiumInterest.length;
}

function currentInterestList() {
  if (GH_ON && interestCache) return interestCache;
  return db.premiumInterest;
}

if (GH_ON) {
  ghLoadInterest()
    .then((list) => console.log(`[premium-interest] lista externa cargada: ${list.length} correos`))
    .catch((e) => console.error("[premium-interest] carga inicial falló:", e.message));
}

// ---------- Base de datos externa (repo privado de GitHub) ----------
// El disco de Render (plan Free) es efímero: cuando la instancia se duerme o
// se redespliega, games.json desaparece y los jugadores «no han jugado hoy»
// aunque hayan jugado por la mañana. Para que eso no pase, la base entera
// (partidas, sesiones y replays) se replica en el mismo repo privado que la
// lista Premium, en el archivo GH_DB_FILE. Al arrancar se fusiona lo de
// GitHub con lo local, y cada guardado local programa una subida diferida.
// Sin las variables GH_*, todo sigue como antes (solo disco local).
const GH_DB_FILE = process.env.GH_DB_FILE || "games-db.json";
let dbSha = null;
let dbLoaded = false;
let dbPushTimer = null;
let dbPushing = false;

function sessionScore(s) {
  return (s.finished ? 1000 : 0) + (s.cluesShown || 0) * 10 + (s.attemptsUsed || 0);
}

async function ghLoadDb() {
  const r = await ghRequest("GET", `/repos/${GH_REPO}/contents/${GH_DB_FILE}`);
  if (r.status === 200 && r.json && r.json.content) {
    const parsed = JSON.parse(Buffer.from(r.json.content, "base64").toString("utf8"));
    dbSha = r.json.sha || null;
    const remoteGames = Array.isArray(parsed.games) ? parsed.games : [];
    const key = (g) => [g.playerId, g.date, g.matchId, g.finishedAt].join("|");
    const seen = new Set(db.games.map(key));
    for (const g of remoteGames) {
      if (!seen.has(key(g))) {
        db.games.push(g);
        seen.add(key(g));
      }
    }
    const remoteSessions = parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {};
    for (const [k, s] of Object.entries(remoteSessions)) {
      if (!db.sessions[k] || sessionScore(s) > sessionScore(db.sessions[k])) db.sessions[k] = s;
    }
    const remoteReplays = parsed.replays && typeof parsed.replays === "object" ? parsed.replays : {};
    for (const [k, v] of Object.entries(remoteReplays)) {
      if (!db.replays[k]) db.replays[k] = v;
    }
    dbLoaded = true;
    saveDbNow();
    console.log(
      `[games-db] base externa fusionada: ${db.games.length} partidas, ${Object.keys(db.sessions).length} sesiones`
    );
  } else if (r.status === 404) {
    dbSha = null;
    dbLoaded = true;
    scheduleDbPush();
  } else {
    throw new Error("GitHub GET " + r.status);
  }
}

async function ghSaveDb() {
  if (dbPushing) {
    scheduleDbPush();
    return;
  }
  dbPushing = true;
  try {
    const snapshot = JSON.stringify(
      { games: db.games, sessions: db.sessions, replays: db.replays },
      null,
      2
    );
    const put = () => {
      const payload = {
        message: "Base del juego: actualización",
        content: Buffer.from(snapshot, "utf8").toString("base64"),
      };
      if (dbSha) payload.sha = dbSha;
      return ghRequest("PUT", `/repos/${GH_REPO}/contents/${GH_DB_FILE}`, payload);
    };
    let r = await put();
    if (r.status === 409 || r.status === 422) {
      // Sha desactualizado: refrescarlo y reintentar una vez con el mismo snapshot.
      const g = await ghRequest("GET", `/repos/${GH_REPO}/contents/${GH_DB_FILE}`);
      if (g.status === 200 && g.json) dbSha = g.json.sha || null;
      r = await put();
    }
    if (r.status === 200 || r.status === 201) {
      if (r.json && r.json.content && r.json.content.sha) dbSha = r.json.content.sha;
    } else {
      console.error("[games-db] GitHub PUT devolvió " + r.status);
    }
  } catch (e) {
    console.error("[games-db] subida falló:", e.message);
  } finally {
    dbPushing = false;
  }
}

function scheduleDbPush() {
  if (!GH_ON) return;
  if (dbPushTimer) return;
  dbPushTimer = setTimeout(() => {
    dbPushTimer = null;
    ghSaveDb();
  }, 4000);
}

// Subida inmediata, sin esperar al diferido: se usa cuando una partida
// termina, para que ni un reinicio brusco en los 4 s siguientes la pierda.
function pushDbNow() {
  if (!GH_ON) return;
  if (dbPushTimer) {
    clearTimeout(dbPushTimer);
    dbPushTimer = null;
  }
  ghSaveDb();
}

if (GH_ON) {
  ghLoadDb().catch((e) => console.error("[games-db] carga inicial falló:", e.message));
}

// ---------- Utilidades del juego ----------
function todayUtc() {
  const now = new Date();
  return {
    date: now.toISOString().slice(0, 10),
    dayNumber: Math.floor(now.getTime() / 86400000),
  };
}
function dailyMatch(dayNumber) {
  const index = ((dayNumber % BANK.length) + BANK.length) % BANK.length;
  return { match: BANK[index], index };
}
function validPlayerId(id) {
  return typeof id === "string" && /^[A-Za-z0-9-]{16,64}$/.test(id);
}
function canonical(value, list) {
  if (!value) return "";
  const v = String(value).trim();
  const found = list.find((x) => x.toLowerCase() === v.toLowerCase());
  return found || "";
}
function cluesFor(match, lang) {
  return lang === "es" ? match.cluesEs : match.clues;
}
function factFor(match, lang) {
  return lang === "es" ? match.factEs : match.fact;
}

function getSession(store, playerId) {
  const { date, dayNumber } = todayUtc();
  const { match, index } = dailyMatch(dayNumber);
  const key = playerId + "|" + date;
  let s = store[key];
  if (!s || s.matchId !== match.id) {
    s = {
      playerId,
      date,
      matchId: match.id,
      cluesShown: 1,
      attemptsUsed: 0,
      finished: false,
      won: false,
      fans: 0,
      fillPct: null,
      cluesUsed: null,
      guesses: [],
      recorded: false,
    };
    store[key] = s;
  }
  return { s, match, index, date };
}

function gameState(s, match, index, lang) {
  return {
    date: s.date,
    matchNumber: index + 1,
    totalMatches: BANK.length,
    totalClues: match.clues.length,
    revealedClues: cluesFor(match, lang).slice(0, s.cluesShown),
    cluesShown: s.cluesShown,
    attemptsLeft: Math.max(0, MAX_ATTEMPTS - s.attemptsUsed),
    maxAttempts: MAX_ATTEMPTS,
    finished: s.finished,
    won: s.won,
    capacity: match.capacity,
    fans: s.won ? s.fans : 0,
    fillPct: s.won ? s.fillPct ?? fillPctFor(s.cluesShown) : fillPctFor(s.cluesShown),
    fansNow: s.won ? s.fans : fansFor(match.capacity, s.cluesShown),
    fansNext:
      s.finished || s.cluesShown >= match.clues.length
        ? null
        : fansFor(match.capacity, s.cluesShown + 1),
    guesses: s.guesses,
    reveal: s.finished
      ? {
          home: match.home,
          away: match.away,
          comp: match.comp,
          year: match.year,
          score: match.score,
          venue: match.venue,
          goals: match.goals,
          fact: factFor(match, lang),
        }
      : null,
    options: { teams: TEAMS, competitions: COMPETITIONS, years: YEARS },
  };
}

function applyGuess(s, match, body) {
  const vals = {
    teamA: canonical(body.teamA, TEAMS),
    teamB: canonical(body.teamB, TEAMS),
    comp: canonical(body.comp, COMPETITIONS),
    year: canonical(body.year, YEARS),
  };
  const keys = ["teamA", "teamB", "comp", "year"];
  const filled = keys.filter((k) => vals[k] !== "");
  if (filled.length === 0) return { error: "empty" };
  const checks = {
    teamA: vals.teamA ? vals.teamA === match.home || vals.teamA === match.away : null,
    teamB: vals.teamB ? vals.teamB === match.home || vals.teamB === match.away : null,
    comp: vals.comp ? vals.comp === match.comp : null,
    year: vals.year ? vals.year === match.year : null,
  };
  const pairOk =
    vals.teamA !== "" &&
    vals.teamB !== "" &&
    ((vals.teamA === match.home && vals.teamB === match.away) ||
      (vals.teamA === match.away && vals.teamB === match.home));
  const solved =
    filled.length === 4 && pairOk && checks.comp === true && checks.year === true;

  s.guesses.push({ ...vals, checks });
  s.attemptsUsed += 1;
  if (solved) {
    s.finished = true;
    s.won = true;
    s.fans = fansFor(match.capacity, s.cluesShown);
    s.fillPct = fillPctFor(s.cluesShown);
    s.cluesUsed = s.cluesShown;
  } else if (s.attemptsUsed >= MAX_ATTEMPTS) {
    s.finished = true;
  } else if (s.cluesShown < match.clues.length) {
    s.cluesShown += 1;
  }
  return { checks, filledCount: filled.length, correctCount: filled.filter((k) => checks[k]).length };
}

// Registra la partida terminada en la «base de datos» de esta instancia.
function recordFinished(s, lang) {
  if (s.recorded || !s.finished) return;
  s.recorded = true;
  db.games.push({
    playerId: s.playerId,
    date: s.date,
    matchId: s.matchId,
    won: s.won,
    cluesUsed: s.won ? s.cluesUsed : null,
    fans: s.won ? s.fans : 0,
    fillPct: s.won ? s.fillPct : null,
    attemptsUsed: s.attemptsUsed,
    lang: lang === "es" ? "es" : "en",
    finishedAt: new Date().toISOString(),
  });
}

// ---------- Estadísticas ----------
function playerStats(playerId) {
  const games = db.games.filter((g) => g.playerId === playerId);
  const wins = games.filter((g) => g.won);
  const byDate = new Map(games.map((g) => [g.date, g]));
  // Racha: días consecutivos (terminando hoy o ayer) con victoria.
  let streak = 0;
  let cursor = new Date(todayUtc().date + "T00:00:00Z");
  if (!(byDate.get(cursor.toISOString().slice(0, 10)) || {}).won) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  while (true) {
    const g = byDate.get(cursor.toISOString().slice(0, 10));
    if (g && g.won) {
      streak++;
      cursor.setUTCDate(cursor.getUTCDate() - 1);
    } else break;
  }
  let maxStreak = 0;
  let run = 0;
  const sorted = [...games].sort((a, b) => a.date.localeCompare(b.date));
  let prev = null;
  for (const g of sorted) {
    if (g.won) {
      if (prev) {
        const diff =
          (Date.parse(g.date + "T00:00:00Z") - Date.parse(prev + "T00:00:00Z")) / 86400000;
        run = diff === 1 ? run + 1 : 1;
      } else run = 1;
      maxStreak = Math.max(maxStreak, run);
      prev = g.date;
    } else {
      run = 0;
      prev = g.date;
    }
  }
  const dist = [0, 0, 0, 0, 0, 0];
  for (const g of wins) if (g.cluesUsed >= 1 && g.cluesUsed <= 6) dist[g.cluesUsed - 1]++;
  const { date } = todayUtc();
  const todayGame = byDate.get(date) || null;
  return {
    played: games.length,
    wins: wins.length,
    winPct: games.length ? Math.round((wins.length / games.length) * 100) : 0,
    streak,
    maxStreak,
    totalFans: wins.reduce((sum, g) => sum + (g.fans || 0), 0),
    cluesDistribution: dist,
    today: todayGame
      ? { won: todayGame.won, cluesUsed: todayGame.cluesUsed, fans: todayGame.fans }
      : null,
  };
}

function communityToday(playerId) {
  const { date } = todayUtc();
  const todays = db.games.filter((g) => g.date === date);
  const mine = todays.find((g) => g.playerId === playerId);
  if (!mine) {
    // Antes de terminar tu partida no se ve nada: los números no deben influir.
    return { finished: 0, distribution: [0, 0, 0, 0, 0, 0], failed: 0, showPercentages: false, percentages: null, myClue: null };
  }
  const distribution = [0, 0, 0, 0, 0, 0];
  let failed = 0;
  for (const g of todays) {
    if (g.won && g.cluesUsed >= 1 && g.cluesUsed <= 6) distribution[g.cluesUsed - 1]++;
    else if (!g.won) failed++;
  }
  const finished = todays.length;
  const showPercentages = finished >= 20;
  return {
    finished,
    distribution,
    failed,
    showPercentages,
    percentages: showPercentages
      ? {
          byClue: distribution.map((n) => Math.round((n / finished) * 100)),
          failed: Math.round((failed / finished) * 100),
        }
      : null,
    myClue: mine.won ? mine.cluesUsed : null,
  };
}

function ownerStats() {
  const { date } = todayUtc();
  const games = db.games;
  const todays = games.filter((g) => g.date === date);
  const wins = games.filter((g) => g.won);
  const winsToday = todays.filter((g) => g.won);
  const dist = [0, 0, 0, 0, 0, 0];
  for (const g of wins) if (g.cluesUsed >= 1 && g.cluesUsed <= 6) dist[g.cluesUsed - 1]++;
  return {
    uniquePlayers: new Set(games.map((g) => g.playerId)).size,
    totalGames: games.length,
    gamesToday: todays.length,
    wins: wins.length,
    winsToday: winsToday.length,
    winPct: games.length ? Math.round((wins.length / games.length) * 1000) / 10 : 0,
    winPctToday: todays.length ? Math.round((winsToday.length / todays.length) * 1000) / 10 : 0,
    failed: games.length - wins.length,
    totalFans: wins.reduce((sum, g) => sum + (g.fans || 0), 0),
    cluesDistribution: dist,
    lastGames: games.slice(-15).reverse(),
    premiumInterest: currentInterestList(),
  };
}

// ---------- HTTP ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 100000) reject(new Error("Body too large"));
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function ownerPage(res, stats) {
  const rows = stats.lastGames
    .map(
      (g) =>
        `<tr><td>${g.finishedAt}</td><td>${g.date}</td><td>${g.matchId}</td><td>${g.won ? "✅ Victoria" : "❌ Derrota"}</td><td>${g.cluesUsed ?? "—"}</td><td>${(g.fans || 0).toLocaleString("es-ES")}</td><td>${g.lang}</td></tr>`
    )
    .join("");
  const distRows = stats.cluesDistribution
    .map((n, i) => `<tr><td>Pista ${i + 1}</td><td>${n}</td></tr>`)
    .join("");
  const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const interestRows = (stats.premiumInterest || [])
    .map((x) => `<tr><td>${esc(x.email)}</td><td>${esc(x.at)}</td><td>${esc(x.lang)}</td></tr>`)
    .join("");
  const html = `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Guess the Match — Estadísticas del propietario</title>
<style>body{font-family:system-ui,sans-serif;background:#0b1526;color:#eaf2ff;margin:0;padding:24px}
h1{font-size:22px}h2{font-size:17px;margin-top:28px}.cards{display:flex;flex-wrap:wrap;gap:12px}
.card{background:#12233f;border:1px solid #24466e;border-radius:12px;padding:14px 18px;min-width:140px}
.card b{display:block;font-size:24px}.card span{color:#9db8d9;font-size:13px}
table{border-collapse:collapse;width:100%;max-width:820px}td,th{border-bottom:1px solid #24466e;padding:6px 8px;text-align:left;font-size:14px}
.mut{color:#9db8d9}</style></head><body>
<h1>🏟️ Guess the Match — Panel del propietario</h1>
<p class="mut">Acumulados reales de ESTA instancia (data/games.json). Hoy: ${todayUtc().date}</p>
<div class="cards">
<div class="card"><b>${stats.uniquePlayers}</b><span>Jugadores únicos</span></div>
<div class="card"><b>${stats.totalGames}</b><span>Partidas totales</span></div>
<div class="card"><b>${stats.gamesToday}</b><span>Partidas hoy</span></div>
<div class="card"><b>${stats.winPct}%</b><span>% de victoria (total)</span></div>
<div class="card"><b>${stats.winPctToday}%</b><span>% de victoria (hoy)</span></div>
<div class="card"><b>${stats.totalFans.toLocaleString("es-ES")}</b><span>Aficionados totales</span></div>
</div>
<h2>Distribución de aciertos por pista</h2>
<table><tr><th>Resuelto en</th><th>Partidas</th></tr>${distRows}
<tr><td>Sin resolver (derrotas)</td><td>${stats.failed}</td></tr></table>
<h2>Avisos Premium (${(stats.premiumInterest || []).length})</h2>
<table><tr><th>Correo</th><th>Cuándo</th><th>Idioma</th></tr>${interestRows || '<tr><td colspan="3">Todavía nadie ha pedido aviso.</td></tr>'}</table>
<h2>Últimas partidas registradas</h2>
<table><tr><th>Cuándo</th><th>Fecha</th><th>Partido</th><th>Resultado</th><th>Pista</th><th>Fans</th><th>Idioma</th></tr>${rows || '<tr><td colspan="7">Todavía no hay partidas registradas.</td></tr>'}</table>
</body></html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;

    // --- Página de estadísticas del propietario ---
    if (pathname === "/owner" || pathname === "/owner.json") {
      const key = url.searchParams.get("key") || "";
      const ok =
        key.length === OWNER_KEY.length &&
        crypto.timingSafeEqual(Buffer.from(key), Buffer.from(OWNER_KEY));
      if (!ok) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("403 — clave incorrecta. Usa /owner?key=TU_CLAVE");
      }
      const stats = ownerStats();
      if (pathname === "/owner.json") return sendJson(res, 200, stats);
      return ownerPage(res, stats);
    }

    // --- API del juego ---
    if (pathname.startsWith("/api/")) {
      // Catálogo Premium «por equipo»: público, solo conteos (sin respuestas).
      if (pathname === "/api/premium" && req.method === "GET") {
        return sendJson(res, 200, premiumCatalog());
      }
      // Lista de avisos Premium: guarda el correo de quien pide que le avisen
      // cuando Premium salga. Sin playerId: vale para cualquier visitante.
      if (pathname === "/api/premium-interest" && req.method === "POST") {
        const b = await readBody(req);
        const email = String(b.email || "").trim().toLowerCase();
        if (email.length > 120 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(email)) {
          return sendJson(res, 400, { error: "Invalid email" });
        }
        const count = await addPremiumInterest(email, b.lang === "es" ? "es" : "en");
        return sendJson(res, 200, { ok: true, count });
      }
      const body = req.method === "POST" ? await readBody(req) : {};
      const playerId = body.playerId || url.searchParams.get("playerId") || "";
      const lang = (body.lang || url.searchParams.get("lang") || "en") === "es" ? "es" : "en";
      if (!validPlayerId(playerId)) {
        return sendJson(res, 400, { error: "Reload the page to start playing." });
      }

      if (pathname === "/api/today" && req.method === "GET") {
        const { s, match, index } = getSession(db.sessions, playerId);
        saveDb();
        return sendJson(res, 200, gameState(s, match, index, lang));
      }
      if (pathname === "/api/guess" && req.method === "POST") {
        const { s, match, index } = getSession(db.sessions, playerId);
        if (s.finished) {
          return sendJson(res, 200, { game: gameState(s, match, index, lang), checks: null, filledCount: 0, correctCount: 0 });
        }
        const result = applyGuess(s, match, body);
        if (result.error) return sendJson(res, 400, { error: "empty" });
        if (s.finished) {
          recordFinished(s, lang);
          saveDbNow();
          pushDbNow();
        } else {
          saveDb();
        }
        return sendJson(res, 200, { game: gameState(s, match, index, lang), ...result });
      }
      if (pathname === "/api/reveal" && req.method === "POST") {
        const { s, match, index } = getSession(db.sessions, playerId);
        if (!s.finished && s.cluesShown < match.clues.length) s.cluesShown += 1;
        saveDb();
        return sendJson(res, 200, gameState(s, match, index, lang));
      }
      if (pathname === "/api/stats" && req.method === "GET") {
        return sendJson(res, 200, playerStats(playerId));
      }
      if (pathname === "/api/community" && req.method === "GET") {
        return sendJson(res, 200, communityToday(playerId));
      }
      // --- Replay de práctica del partido de hoy (no cuenta en estadísticas) ---
      if (pathname === "/api/replay/start" && req.method === "POST") {
        const { date, dayNumber } = todayUtc();
        const { match } = dailyMatch(dayNumber);
        db.replays[playerId + "|" + date] = {
          playerId, date, matchId: match.id, cluesShown: 1, attemptsUsed: 0,
          finished: false, won: false, fans: 0, fillPct: null, cluesUsed: null,
          guesses: [], recorded: true,
        };
        saveDb();
        const { s, index } = { s: db.replays[playerId + "|" + date], index: dailyMatch(dayNumber).index };
        return sendJson(res, 200, gameState(s, match, index, lang));
      }
      if (pathname === "/api/replay/state" && req.method === "GET") {
        const { s, match, index } = getSession(db.replays, playerId);
        return sendJson(res, 200, gameState(s, match, index, lang));
      }
      if (pathname === "/api/replay/guess" && req.method === "POST") {
        const { s, match, index } = getSession(db.replays, playerId);
        if (s.finished) {
          return sendJson(res, 200, { game: gameState(s, match, index, lang), checks: null, filledCount: 0, correctCount: 0 });
        }
        const result = applyGuess(s, match, body);
        if (result.error) return sendJson(res, 400, { error: "empty" });
        saveDb();
        return sendJson(res, 200, { game: gameState(s, match, index, lang), ...result });
      }
      if (pathname === "/api/replay/reveal" && req.method === "POST") {
        const { s, match, index } = getSession(db.replays, playerId);
        if (!s.finished && s.cluesShown < match.clues.length) s.cluesShown += 1;
        saveDb();
        return sendJson(res, 200, gameState(s, match, index, lang));
      }
      return sendJson(res, 404, { error: "not found" });
    }

    // --- Ficheros estáticos ---
    let filePath = pathname === "/" ? "/index.html" : pathname;
    filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, "");
    const full = path.join(PUBLIC_DIR, filePath);
    if (!full.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }
    fs.readFile(full, (err, data) => {
      if (err) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("404");
      }
      res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
      res.end(data);
    });
  } catch (err) {
    sendJson(res, 500, { error: String(err && err.message ? err.message : err) });
  }
});

server.listen(PORT, () => {
  console.log(`Guess the Match escuchando en http://localhost:${PORT}`);
  console.log(`Panel del propietario: http://localhost:${PORT}/owner?key=${OWNER_KEY}`);
});
process.on("SIGTERM", () => { saveDbNow(); process.exit(0); });
process.on("SIGINT", () => { saveDbNow(); process.exit(0); });
