'use strict';
// Servicio de programación (EPG): cruza los tvg-id de las listas con guides.json de iptv-org
// para bajar sólo las guías de i.mjh.nz que hacen falta y guarda un índice compacto en disco.
// Para Pluto TV consulta su API al vuelo, con una caché corta por canal.

const fs = require('fs');
const path = require('path');
const { parseXmltv, upcoming, plutoTimelines } = require('./guide');
const { writeAtomic } = require('./channels');

const GUIDES_URL = 'https://iptv-org.github.io/api/guides.json';
const MJH_BASE = 'https://raw.githubusercontent.com/matthuisman/i.mjh.nz/master';
const HOUR_MS = 3600 * 1000;
const GUIDES_CACHE_MS = 24 * HOUR_MS;
const PLUTO_CACHE_MS = 15 * 60 * 1000;
const GUIDES_TIMEOUT_MS = 30000;
const GUIDE_TIMEOUT_MS = 60000;

function readIndex(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const map = new Map();
      for (const [k, v] of Object.entries(raw)) {
        if (Array.isArray(v)) map.set(k, v);
      }
      return map;
    }
  } catch {
    // primera vez o archivo ilegible
  }
  return new Map();
}

function createEpg({
  dataDir,
  guidesUrl = GUIDES_URL,
  mjhBase = MJH_BASE,
  plutoGuide,
  now = Date.now,
  log = console.log,
}) {
  const epgFile = path.join(dataDir, 'epg.json');
  const base = mjhBase.replace(/\/+$/, '');
  const index = readIndex(epgFile); // tvgId → programas[]
  const plutoCache = new Map(); // plutoId → { list, at }
  let mjhGuides = null; // entradas de i.mjh.nz filtradas de guides.json
  let mjhGuidesAt = 0;

  async function loadGuides() {
    const ts = now();
    if (mjhGuides && ts - mjhGuidesAt < GUIDES_CACHE_MS) return mjhGuides;
    try {
      const res = await fetch(guidesUrl, { signal: AbortSignal.timeout(GUIDES_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('guides.json inválido');
      const entries = [];
      for (const entry of data) {
        if (!entry || entry.site !== 'i.mjh.nz' || !entry.channel || typeof entry.site_id !== 'string') continue;
        const sep = entry.site_id.indexOf('#');
        if (sep <= 0 || sep === entry.site_id.length - 1) continue;
        entries.push({
          tvgId: `${entry.channel}@${entry.feed || 'SD'}`,
          route: entry.site_id.slice(0, sep),
          xmlId: entry.site_id.slice(sep + 1),
        });
      }
      mjhGuides = entries;
      mjhGuidesAt = ts;
    } catch (err) {
      log(`[epg] no pude bajar guides.json: ${err.message}`);
    }
    return mjhGuides;
  }

  async function refresh(channels) {
    const wanted = new Set();
    for (const c of channels || []) {
      if (c && c.source && c.source.type === 'm3u' && c.source.tvgId) {
        wanted.add(c.source.tvgId);
      }
    }
    if (!wanted.size) return;

    const entries = await loadGuides();
    if (!entries) return;

    const byRoute = new Map(); // ruta → Set<xmlId>, en orden de aparición
    const byTvgId = new Map(); // tvgId → entradas en orden de guides.json
    for (const entry of entries) {
      if (!wanted.has(entry.tvgId)) continue;
      let ids = byRoute.get(entry.route);
      if (!ids) {
        ids = new Set();
        byRoute.set(entry.route, ids);
      }
      ids.add(entry.xmlId);

      let candidates = byTvgId.get(entry.tvgId);
      if (!candidates) {
        candidates = [];
        byTvgId.set(entry.tvgId, candidates);
      }
      candidates.push(entry);
    }
    if (!byRoute.size) return;

    const ts = now();
    const from = ts - 3 * HOUR_MS;
    const to = ts + 36 * HOUR_MS;
    const parsedByRoute = new Map();
    const failedRoutes = new Set();

    // Bajamos de a una para que V8 libere cada XML grande antes de pedir el siguiente.
    for (const [route, xmlIds] of byRoute) {
      try {
        const res = await fetch(`${base}/${route}.xml`, { signal: AbortSignal.timeout(GUIDE_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const xml = await res.text();
        parsedByRoute.set(route, parseXmltv(xml, { channels: xmlIds, from, to }));
      } catch (err) {
        failedRoutes.add(route);
        log(`[epg] no pude bajar ${route}: ${err.message}`);
      }
    }

    if (!parsedByRoute.size) return;

    for (const [tvgId, candidates] of byTvgId) {
      let winner = null;
      let hadFailure = false;
      for (const { route, xmlId } of candidates) {
        if (failedRoutes.has(route)) {
          hadFailure = true;
          continue;
        }
        const parsed = parsedByRoute.get(route);
        const list = parsed && parsed.get(xmlId);
        if (list && list.length > 0) {
          winner = list;
          break;
        }
      }
      if (winner) index.set(tvgId, winner);
      else if (!hadFailure) index.delete(tvgId);
    }

    for (const tvgId of index.keys()) {
      if (!wanted.has(tvgId)) index.delete(tvgId);
    }

    try {
      writeAtomic(epgFile, Object.fromEntries(index), (err) => log('[epg] no pude guardar:', err.message));
    } catch (err) {
      log('[epg] no pude guardar:', err.message);
    }
    log(`[epg] ${index.size} canales con guía (${parsedByRoute.size}/${byRoute.size} archivos)`);
  }

  function has(channel) {
    if (!channel || !channel.source) return false;
    const { source } = channel;
    if (source.type === 'pluto') return Boolean(source.plutoId);
    if (source.type === 'm3u' && source.tvgId) {
      return upcoming(index.get(source.tvgId), now(), { hours: 12, max: 1 }).length > 0;
    }
    return false;
  }

  async function programmes(channel) {
    if (!channel || !channel.source) return [];
    const { source } = channel;
    if (source.type === 'pluto' && source.plutoId) {
      if (!plutoGuide) return [];
      const ts = now();
      const cached = plutoCache.get(source.plutoId);
      if (cached && ts - cached.at < PLUTO_CACHE_MS) {
        return upcoming(cached.list, ts, { hours: 12, max: 20 });
      }
      try {
        const json = await plutoGuide(source.plutoId);
        const list = plutoTimelines(json).get(source.plutoId) || [];
        plutoCache.set(source.plutoId, { list, at: now() });
        return upcoming(list, now(), { hours: 12, max: 20 });
      } catch (err) {
        log(`[epg] Pluto ${source.plutoId}: ${err.message}`);
        return [];
      }
    }
    if (source.type === 'm3u' && source.tvgId) {
      return upcoming(index.get(source.tvgId), now(), { hours: 12, max: 20 });
    }
    return [];
  }

  return { refresh, has, programmes };
}

module.exports = { createEpg };
