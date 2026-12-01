// ============ MDF sheet shim ============
// Put this at the TOP of matchday-common.js (before anything else).
//
// Every embed asks for its data with fetch('https://opensheet.elk.sh/<id>/<tab>').
// This shim catches those requests and reads the same tab straight from Google
// instead, returning it in the same shape opensheet does (a list of rows, every
// value a string), so no embed needs to change. If Google fails or returns
// something that doesn't look like the right tab, it falls back to opensheet.
//
// Two ways of reading Google:
//  1. Default: Google's built-in export (no setup). Caveat: it guesses each
//     column's type and can drop cells that don't fit (e.g. "n/a" in a mostly
//     numeric column). Dates/booleans are converted to text.
//  2. Better: paste a Google Sheets API key into SHEETS_API_KEY below. That
//     returns the raw cell values with no type guessing, matching opensheet's
//     ?raw=true. Restrict the key to your site in Google Cloud.
(function () {
  if (window.__mdfSheetShim) return;
  window.__mdfSheetShim = true;

  const SHEETS_API_KEY = '';   // optional — see note above

  const REAL_FETCH = window.fetch.bind(window);
  const OPENSHEET = /^https:\/\/opensheet\.elk\.sh\/([^\/?#]+)\/([^?#]+)/;
  const inflight = {};         // 'id/tab' -> Promise<rows>, so one read per tab per embed

  const looksLikeRows = rows =>
    Array.isArray(rows) && rows.length > 0 &&
    rows.some(r => r && typeof r === 'object' && Object.values(r).some(v => v !== ''));

  // ---- Google: built-in export (JSON) ----
  function cellText(cell) {
    if (!cell || cell.v === null || cell.v === undefined) return '';
    if (typeof cell.v === 'boolean') return cell.v ? 'TRUE' : 'FALSE';
    if (typeof cell.v === 'string' && /^Date\(/.test(cell.v)) return cell.f || cell.v;
    return String(cell.v);
  }
  function readGviz(id, tab) {
    const url = `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:json&headers=1&sheet=${encodeURIComponent(tab)}`;
    return REAL_FETCH(url)
      .then(res => { if (!res.ok) throw new Error('Google HTTP ' + res.status); return res.text(); })
      .then(text => {
        const m = text.match(/setResponse\(([\s\S]*)\);?\s*$/);
        if (!m) throw new Error('Unexpected Google response');
        const obj = JSON.parse(m[1]);
        if (obj.status !== 'ok' || !obj.table) throw new Error('Google status ' + obj.status);
        const labels = obj.table.cols.map(c => String(c.label || '').trim());
        return obj.table.rows.map(r => {
          const row = {};
          labels.forEach((label, i) => { if (label) row[label] = cellText(r.c && r.c[i]); });
          return row;
        });
      });
  }

  // ---- Google: Sheets API (raw values) ----
  function readSheetsApi(id, tab) {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(tab)}` +
      `?key=${encodeURIComponent(SHEETS_API_KEY)}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`;
    return REAL_FETCH(url)
      .then(res => { if (!res.ok) throw new Error('Sheets API HTTP ' + res.status); return res.json(); })
      .then(obj => {
        const values = obj.values || [];
        if (!values.length) return [];
        const labels = values[0].map(v => String(v).trim());
        return values.slice(1).map(r => {
          const row = {};
          labels.forEach((label, i) => {
            if (!label) return;
            const v = r[i];
            row[label] = (v === undefined || v === null) ? '' : (typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v));
          });
          return row;
        });
      });
  }

  function readOpensheet(url) {
    return REAL_FETCH(url).then(res => {
      if (!res.ok) throw new Error('opensheet HTTP ' + res.status);
      return res.json();
    }).then(rows => {
      if (!looksLikeRows(rows)) throw new Error('opensheet returned no usable rows');
      return rows;
    });
  }

  function load(id, tab, originalUrl) {
    const google = SHEETS_API_KEY ? readSheetsApi(id, tab) : readGviz(id, tab);
    return google
      .then(rows => { if (!looksLikeRows(rows)) throw new Error('Google returned no usable rows'); return rows; })
      .catch(err => {
        console.warn('[MDF] Google read of "' + tab + '" failed (' + err.message + ') — using opensheet.');
        return readOpensheet(originalUrl);
      });
  }

  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const m = url.match(OPENSHEET);
    if (!m) return REAL_FETCH(input, init);               // anything else: untouched
    const id = m[1], tab = decodeURIComponent(m[2]), key = id + '/' + tab;
    if (!inflight[key]) {
      inflight[key] = load(id, tab, url);
      inflight[key].catch(() => { delete inflight[key]; }); // allow a later retry
    }
    return inflight[key].then(rows =>
      new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  };
})();
// ============ end MDF sheet shim ============
/* ==========================================================================
   matchday-common.js
   Shared utilities for the matchdayfinance.com dashboard charts.

   Load this BEFORE each chart's own <script> block:
     <script src="https://cdn.jsdelivr.net/gh/YOURUSERNAME/matchday-common@main/matchday-common.js"></script>

   Everything here is namespaced under window.MDF so it can't accidentally
   collide with a chart's own variable/function names.
   ========================================================================== */

window.MDF = (function () {

  // ---------- Season parsing ----------
  // Handles both "2023/24" and "23/24" style formats.
  function seasonStartYear(season) {
    const match = String(season).match(/\d+/);
    if (!match) return 0;
    let year = parseInt(match[0], 10);
    if (year < 100) year += 2000;
    return year;
  }

  // ---------- Ordinal formatting ----------
  // 12 -> "12th", 1 -> "1st", 23 -> "23rd", etc.
  function ordinal(n) {
    if (n === null || n === undefined || isNaN(n)) return '—';
    const num = Math.round(n);
    const rem100 = num % 100;
    if (rem100 >= 11 && rem100 <= 13) return num + 'th';
    switch (num % 10) {
      case 1: return num + 'st';
      case 2: return num + 'nd';
      case 3: return num + 'rd';
      default: return num + 'th';
    }
  }

  // ---------- Color helpers ----------
  function lightenColor(hex, percent) {
    const num = parseInt(hex.replace('#', ''), 16);
    let r = (num >> 16) & 0xFF;
    let g = (num >> 8) & 0xFF;
    let b = num & 0xFF;
    r = Math.round(r + (255 - r) * percent);
    g = Math.round(g + (255 - g) * percent);
    b = Math.round(b + (255 - b) * percent);
    return `rgb(${r},${g},${b})`;
  }

  const DIVISION_COLORS = {
    'Premier League':   '#B8D635',
    'EFL Championship': '#398490',
    'EFL League One':   '#EA8618',
    'EFL League Two':   '#8E44AD',
    'National League':  '#D64550'
  };

  function colorForDivision(division) {
    const base = DIVISION_COLORS[division] || '#7F8C8D';
    return lightenColor(base, 0.2);
  }

  // ---------- Glossary icon ----------
  // One fetch of the Glossary sheet is shared across every icon on the
  // same page, even if several charts each call initGlossaryIcon() —
  // avoids each icon independently re-fetching identical data.
  const glossaryCache = {}; // { sheetId: Promise<rows> }

  function fetchGlossary(sheetId) {
    if (!glossaryCache[sheetId]) {
      glossaryCache[sheetId] = fetch(`https://opensheet.elk.sh/${sheetId}/Glossary`)
        .then(res => res.json())
        .catch(err => {
          console.error('Error loading Glossary sheet:', err);
          return [];
        });
    }
    return glossaryCache[sheetId];
  }

  // Only one glossary panel should ever be open at a time, even across
  // multiple icons on the same page — this listener is only ever attached
  // once, regardless of how many times initGlossaryIcon() gets called.
  let dismissListenerAttached = false;
  function ensureDismissListener() {
    if (dismissListenerAttached) return;
    dismissListenerAttached = true;
    document.addEventListener('click', () => {
      document.querySelectorAll('.mdf-info-panel.open').forEach(p => p.classList.remove('open'));
    });
  }

  /**
   * Wires up a glossary info icon + panel pair that already exist in the
   * DOM (the calling chart builds and positions the HTML itself — this
   * function only handles fetching, filtering, rendering, and click
   * behavior, since where the icon belongs varies per chart's layout).
   *
   * @param {Object} opts
   * @param {string} opts.sheetId   - Google Sheet ID
   * @param {string} opts.section   - Glossary "Section" value to match
   * @param {string} [opts.group]   - Optional "Group" value to further
   *                                  filter within that section.
   * @param {string[]|Function} [opts.terms] - Optional list of exact
   *                                  Measure names to restrict to — so a
   *                                  chart only ever shows definitions for
   *                                  the specific measures it actually
   *                                  plots, not everything filed under its
   *                                  Section/Group. Can be a plain array,
   *                                  or a function returning an array —
   *                                  the function form is re-evaluated
   *                                  every time the panel opens (not just
   *                                  once at page load), which matters for
   *                                  a chart whose relevant measures
   *                                  change depending on some other live
   *                                  state, like which toggle view is
   *                                  currently active.
   * @param {string} opts.buttonId  - element ID of the ⓘ button
   * @param {string} opts.panelId   - element ID of the panel div to fill
   */
  function initGlossaryIcon(opts) {
    const { sheetId, section, group, terms, buttonId, panelId } = opts;
    const btn = document.getElementById(buttonId);
    const panel = document.getElementById(panelId);
    if (!btn || !panel) {
      console.error('initGlossaryIcon: missing button or panel element', opts);
      return;
    }

    panel.classList.add('mdf-info-panel');

    // Re-resolves and re-renders every time the panel opens, rather than
    // once at page load — cheap, since fetchGlossary's own cache means
    // this never triggers a fresh network request after the first call,
    // and it's what lets `terms` be a function reflecting current state.
    function renderPanel() {
      fetchGlossary(sheetId).then(rows => {
        const resolvedTerms = typeof terms === 'function' ? terms() : terms;
        const relevant = rows.filter(r => {
          if (r.Section !== section) return false;
          if (group && r.Group !== group) return false;
          if (resolvedTerms && !resolvedTerms.includes(r.Measure)) return false;
          return true;
        });

        panel.innerHTML = relevant.length
          ? '<dl>' + relevant.map(r => `<dt>${r.Measure}</dt><dd>${r.Definition}</dd>`).join('') + '</dl>'
          : '<span style="font-size:12px; color:#888;">No definitions found.</span>';
      });
    }

    btn.addEventListener('click', (event) => {
      event.stopPropagation(); // don't let this reach the document-level dismiss listener below
      const isOpen = panel.classList.contains('open');
      document.querySelectorAll('.mdf-info-panel.open').forEach(p => p.classList.remove('open'));
      if (!isOpen) {
        renderPanel();

        // Positioned from the icon's actual rendered location (fixed,
        // relative to the iframe's own viewport) rather than relying on
        // the nearest CSS positioned ancestor — that approach turned out
        // to resolve differently across different page layouts, landing
        // the panel in the wrong place depending on surrounding structure.
        const rect = btn.getBoundingClientRect();
        panel.style.position = 'fixed';
        panel.style.top = (rect.bottom + 4) + 'px';
        panel.style.right = (window.innerWidth - rect.right) + 'px';
        panel.style.left = 'auto';
        panel.classList.add('open');
      }
    });

    ensureDismissListener();
  }

  return {
    seasonStartYear,
    ordinal,
    lightenColor,
    colorForDivision,
    initGlossaryIcon
  };

})();
