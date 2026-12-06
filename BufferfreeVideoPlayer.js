// ==UserScript==
// @name         Universal Video Player Pro
// @namespace    universal-video-player
// @version      2.0.7
// @description  Modern floating video player: smart buffering, full preload, HLS/DASH, quality select, resume, network sniffing
// @match        *://*/*
// @run-at       document-idle
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      *
// @require      https://cdn.jsdelivr.net/npm/hls.js@1.6.15/dist/hls.min.js
// @require      https://cdn.jsdelivr.net/npm/dashjs@4.7.4/dist/dash.all.min.js
// ==/UserScript==

(() => {
    'use strict';

    const VERSION = '2.0.7';
    const prev = document.getElementById('uvp-host');
    if (prev) {
        // another copy is already running: the newest version wins
        const pv = prev.dataset.version || '0';
        if (pv.localeCompare(VERSION, undefined, { numeric: true }) >= 0) return;
        prev.remove();
    }

    /* ============================================================
       CONFIG
    ============================================================ */
    const CONFIG = {
        maxBufferSeconds: 1800,                 // HLS: buffer up to 30 min ahead
        maxBufferSize: 400 * 1024 * 1024,       // HLS buffer cap
        dashBufferSeconds: 600,                 // DASH: buffer up to 10 min ahead
        maxCacheBytes: 4 * 1024 * 1024 * 1024,  // HLS: keep every downloaded chunk (stops caching beyond 4 GB, never evicts)
        keepBackSeconds: 3600,                  // DASH: keep up to 1 hour already-watched data
        maxPrefetchBytes: 1024 * 1024 * 1024,   // direct files: skip full preload above 1 GB
        seekSeconds: 10,
        frameStep: 1 / 30,
        resumeMinDuration: 120,                 // remember position only for videos longer than this
        idleHideMs: 2800
    };

    /* ============================================================
       HELPERS / STORAGE
    ============================================================ */
    const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
    const isStream = u => /\.(m3u8|mpd)(?:$|[?#])/i.test(u);
    const isVideoURL = u => /\.(mp4|webm|ogg|m4v|mov|m3u8|mpd)(?:$|[?#])/i.test(u);
    const isSegment = u => /(seg|chunk|frag)[-_]?\d|init[-_]/i.test(u);

    const store = {
        get(k, d) { try { return typeof GM_getValue === 'function' ? GM_getValue(k, d) : d; } catch (e) { return d; } },
        set(k, v) { try { if (typeof GM_setValue === 'function') GM_setValue(k, v); } catch (e) {} }
    };

    const prefs = Object.assign(
        { volume: 1, muted: false, rate: 1, loop: false },
        store.get('prefs', {})
    );
    const savePrefs = () => store.set('prefs', prefs);

    let positions = store.get('positions', {});
    let lastPosSave = 0;
    const posKey = u => u.split('#')[0];
    function savePosition(url, t, d) {
        if (!url || url.startsWith('blob:') || !Number.isFinite(d) || d < CONFIG.resumeMinDuration) return;
        const key = posKey(url);
        if (t < 5 || t > d - 10) delete positions[key];
        else positions[key] = [Math.floor(t), Date.now()];
        const keys = Object.keys(positions);
        if (keys.length > 150) {
            keys.sort((a, b) => positions[a][1] - positions[b][1])
                .slice(0, keys.length - 150).forEach(k => delete positions[k]);
        }
        store.set('positions', positions);
    }

    function formatTime(s) {
        if (!Number.isFinite(s) || s < 0) return '0:00';
        const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = Math.floor(s % 60);
        const p = n => String(n).padStart(2, '0');
        return h ? `${h}:${p(m)}:${p(sec)}` : `${m}:${p(sec)}`;
    }

    /* ============================================================
       NETWORK SNIFFER (safe: PerformanceObserver, no hooks)
    ============================================================ */
    const sniffed = [];
    function sniffEntry(e) {
        const u = e.name;
        if (!u || !isVideoURL(u) || isSegment(u) || sniffed.includes(u)) return;
        sniffed.push(u);
        if (sniffed.length > 40) sniffed.shift();
    }
    try {
        performance.getEntriesByType('resource').forEach(sniffEntry);
        new PerformanceObserver(l => l.getEntries().forEach(sniffEntry))
            .observe({ type: 'resource', buffered: true });
    } catch (e) {}

    /* ============================================================
       STATE
    ============================================================ */
    const S = {
        hls: null, dash: null,
        video: null, orig: null, placeholder: null,
        origState: null,
        cand: null,
        ac: null,
        prefetchReq: null, blobURL: null, preloadText: '',
        statsTimer: null, idleTimer: null,
        open: false, candidates: [],
        positioned: false,
        hlsCache: new Map(), cacheBytes: 0, cacheFull: false,
        fragRanges: new Map(), curFrags: null, loaderClass: null
    };

    /* ============================================================
       ICONS
    ============================================================ */
    const svg = d => `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="${d}"/></svg>`;
    const I = {
        play: svg('M8 5v14l11-7z'),
        pause: svg('M6 19h4V5H6v14zm8-14v14h4V5h-4z'),
        vol: svg('M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02z'),
        mute: svg('M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z'),
        fs: svg('M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z'),
        pip: svg('M19 11h-8v6h8v-6zm4 8V4.98C23 3.88 22.1 3 21 3H3c-1.1 0-2 .88-2 1.98V19c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2zm-2 .02H3V4.97h18v14.05z'),
        close: svg('M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z'),
        max: svg('M3 3h18v18H3V3zm2 2v14h14V5H5z'),
        stats: svg('M5 9.2h3V19H5V9.2zM10.6 5h2.8v14h-2.8V5zm5.6 8H19v6h-2.8v-6z'),
        loop: svg('M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z'),
        refresh: svg('M17.65 6.35A7.95 7.95 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z'),
        film: svg('M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V4h-4z')
    };

    /* ============================================================
       UI (Shadow DOM = immune to website CSS)
    ============================================================ */
    const host = document.createElement('div');
    host.id = 'uvp-host';
    host.dataset.version = VERSION;
    host.style.cssText = 'all:initial;position:absolute;top:0;left:0;width:0;height:0;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
    <style>
        *{box-sizing:border-box;margin:0;padding:0}
        .root{--bg:#0a0c10;--panel:#11141b;--line:#252a35;--text:#eef1f6;--mute:#98a1b3;--acc:#6c8cff;
              font:13px/1.4 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--text)}
        button,select,input{font:inherit;color:inherit;outline:none}
        button{cursor:pointer;border:0;background:none}
        [hidden]{display:none!important}

        #launch{position:fixed;right:16px;bottom:16px;width:40px;height:40px;display:flex;align-items:center;justify-content:center;
            border-radius:50%;border:1px solid rgba(255,255,255,.18);background:rgba(17,20,27,.85);
            backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);color:var(--acc);
            box-shadow:0 6px 20px rgba(0,0,0,.45);opacity:.8;transition:opacity .2s,border-color .2s;
            touch-action:none;cursor:grab}
        #launch:hover{opacity:1;border-color:var(--acc)}
        #launch svg{width:20px;height:20px}

        #panel{position:absolute;left:0;top:0;width:960px;height:540px;min-width:340px;min-height:240px;
            display:none;flex-direction:column;background:var(--bg);border:1px solid var(--line);border-radius:12px;
            overflow:hidden;resize:both;container-type:inline-size;box-shadow:0 20px 70px rgba(0,0,0,.65)}
        #panel.active{display:flex}
        #panel.max,#panel:fullscreen{position:fixed!important;left:0!important;top:0!important;width:100vw!important;
            height:100vh!important;border-radius:0;resize:none;border:0}

        #head{position:absolute;top:0;left:0;right:0;z-index:6;display:flex;align-items:center;justify-content:space-between;
            gap:10px;padding:6px 8px 16px 14px;background:linear-gradient(rgba(0,0,0,.82),rgba(0,0,0,0));
            cursor:grab;user-select:none;-webkit-user-select:none;touch-action:none;transition:opacity .25s}
        #head:active{cursor:grabbing}
        #panel.idle #head{opacity:0;pointer-events:none}
        #head .grp{flex-wrap:nowrap;min-width:0}
        #brand{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
        #brand b{color:var(--acc)}
        #badge{margin-left:8px;padding:2px 8px;border-radius:999px;background:rgba(255,255,255,.12);color:#cfd6e4;
            font-size:11px;font-weight:600}
        #sources{flex:0 1 230px;min-width:0;background:rgba(20,24,34,.85)}
        .grp{display:flex;align-items:center;gap:6px;flex-wrap:wrap}

        .ib{width:34px;height:34px;display:inline-flex;align-items:center;justify-content:center;
            border-radius:10px;color:var(--text);transition:.15s}
        .ib:hover{background:rgba(255,255,255,.1)}
        .ib.on{color:var(--acc);background:rgba(108,140,255,.15)}
        .btn{padding:7px 12px;border-radius:10px;background:#1b2030;border:1px solid var(--line);transition:.15s;white-space:nowrap}
        .btn:hover{background:#262d40;border-color:#364058}
        .btn.pri{background:var(--acc);border-color:var(--acc);color:#fff;font-weight:600}
        .btn.pri:hover{filter:brightness(1.1)}
        select,input[type=text]{background:#1b2030;border:1px solid var(--line);border-radius:10px;padding:7px 10px;min-width:0}
        select:focus,input[type=text]:focus{border-color:var(--acc)}
        select option{background:#1b2030}

        

        #stage{position:relative;flex:1;min-height:0;background:#000;overflow:hidden;
            display:flex;align-items:center;justify-content:center}
        #panel.idle #stage{cursor:none}
        #stage video{width:100%;height:100%;object-fit:contain;background:#000;max-height:100%}

        #empty{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;
            gap:8px;text-align:center;padding:24px;color:var(--mute);pointer-events:none}
        #empty svg{width:56px;height:56px;color:#2b3345}
        #empty h2{color:var(--text);font-size:18px}
        #spinner{position:absolute;width:46px;height:46px;border-radius:50%;border:4px solid rgba(255,255,255,.18);
            border-top-color:var(--acc);animation:spin .8s linear infinite;display:none;pointer-events:none}
        #stage.loading #spinner{display:block}
        @keyframes spin{to{transform:rotate(360deg)}}
        #toast{position:absolute;top:58px;left:50%;transform:translateX(-50%) translateY(-8px);
            padding:8px 16px;border-radius:999px;background:rgba(0,0,0,.72);backdrop-filter:blur(8px);
            font-weight:600;opacity:0;transition:.2s;pointer-events:none;white-space:nowrap}
        #toast.show{opacity:1;transform:translateX(-50%)}

        #statsPanel{position:absolute;top:58px;left:12px;display:none;padding:10px 14px;border-radius:12px;
            background:rgba(10,12,16,.78);backdrop-filter:blur(10px);font:12px/1.7 ui-monospace,Consolas,monospace;
            color:#c4cde0;pointer-events:none;max-width:calc(100% - 24px)}
        #statsPanel.visible{display:block}
        #statsPanel span{color:var(--acc)}

        #controls{position:absolute;left:0;right:0;bottom:0;padding:34px 16px 12px;
            background:linear-gradient(to top,rgba(0,0,0,.88),rgba(0,0,0,0));transition:opacity .25s}
        #panel.idle #controls{opacity:0;pointer-events:none}

        #tl{position:relative;height:16px;display:flex;align-items:center;cursor:pointer;touch-action:none;margin-bottom:6px}
        #tl::before{content:"";position:absolute;left:0;right:0;height:4px;border-radius:4px;background:rgba(255,255,255,.22);transition:height .12s}
        #tl:hover::before{height:6px}
        #bufs{position:absolute;left:0;right:0;height:4px;pointer-events:none;transition:height .12s}
        #bufs i{position:absolute;top:0;height:100%;background:#2ecc71;opacity:.7;border-radius:4px}
        #prog{position:absolute;left:0;height:4px;border-radius:4px;pointer-events:none;width:0;background:var(--acc);transition:height .12s}
        #tl:hover #bufs,#tl:hover #prog{height:6px}
        #tip{position:absolute;bottom:22px;transform:translateX(-50%);display:none;flex-direction:column;
            align-items:center;gap:4px;pointer-events:none}
        #tl:hover #tip{display:flex}
        #pvv{width:176px;height:99px;object-fit:cover;border-radius:8px;border:2px solid rgba(255,255,255,.85);
            background:#000;box-shadow:0 6px 20px rgba(0,0,0,.6)}
        #tipt{padding:2px 8px;border-radius:6px;background:rgba(0,0,0,.85);font-size:11px}

        .row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
        #time{color:#d3d9e6;font-size:12px;font-variant-numeric:tabular-nums;margin:0 6px;white-space:nowrap}
        #vol{width:80px;accent-color:var(--acc)}
        #controls .btn{background:rgba(255,255,255,.1);border-color:transparent;padding:6px 10px}
        #controls select{background:rgba(255,255,255,.1);border-color:transparent;padding:6px 8px}

        @container (max-width:560px){#brandname{display:none}#vol{display:none}}
        @container (max-width:430px){#bBack,#bFwd{display:none}}
        @media(max-width:650px){
            #panel{position:fixed!important;left:0!important;top:0!important;width:100vw!important;
                height:100vh!important;height:100dvh!important;border-radius:0;resize:none;border:0}
            #head{cursor:default}
            #sources{flex:1 1 90px}
            .row{justify-content:center}
        }
    </style>

    <div class="root">
        <button id="launch" title="Open player (Alt+P) - drag to move">${I.film}</button>

        <div id="panel">
            <header id="head">
                <div id="brand"><span id="brandname"><b>Universal</b> Player Pro <small style="color:#8b94a7;font-weight:500">v${VERSION}</small></span><span id="badge">Idle</span></div>
                <div class="grp">
                    <select id="sources"><option value="">Detected sources</option></select>
                    <button class="ib" id="bRefresh" title="Rescan page">${I.refresh}</button>
                    <button class="ib" id="bStats" title="Stats">${I.stats}</button>
                    <button class="ib" id="bMax" title="Maximize">${I.max}</button>
                    <button class="ib" id="bFs" title="Fullscreen (F)">${I.fs}</button>
                    <button class="ib" id="bClose" title="Close (Esc)">${I.close}</button>
                </div>
            </header>

            <div id="stage">
                <div id="empty">${I.film}<h2>No video loaded</h2><p>Pick a detected source or paste a direct URL.</p></div>
                <div id="spinner"></div>
                <div id="toast"></div>
                <div id="statsPanel"></div>

                <div id="controls">
                    <div id="tl"><div id="bufs"></div><div id="prog"></div><div id="tip"><video id="pvv" muted playsinline preload="auto" hidden></video><div id="tipt">0:00</div></div></div>
                    <div class="row">
                        <div class="grp">
                            <button class="ib" id="bPlay" title="Play / Pause (Space)">${I.play}</button>
                            <button class="btn" id="bBack">−10s</button>
                            <button class="btn" id="bFwd">+10s</button>
                            <button class="ib" id="bMute" title="Mute (M)">${I.vol}</button>
                            <input id="vol" type="range" min="0" max="1" step="0.01" value="1">
                            <span id="time">0:00 / 0:00</span>
                        </div>
                        <div class="grp">
                            <select id="quality" hidden title="Quality"></select>
                            <select id="speed" title="Speed">
                                <option value="0.25">0.25x</option><option value="0.5">0.5x</option>
                                <option value="0.75">0.75x</option><option value="1" selected>1x</option>
                                <option value="1.25">1.25x</option><option value="1.5">1.5x</option>
                                <option value="1.75">1.75x</option><option value="2">2x</option>
                                <option value="2.5">2.5x</option><option value="3">3x</option>
                                <option value="4">4x</option>
                            </select>
                            <button class="ib" id="bLoop" title="Loop">${I.loop}</button>
                            <button class="ib" id="bPip" title="Picture in Picture (I)">${I.pip}</button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>`;

    document.documentElement.appendChild(host);

    const $ = id => shadow.getElementById(id);
    const panel = $('panel'), stage = $('stage'), head = $('head');
    const el = {
        launch: $('launch'), badge: $('badge'), sources: $('sources'),
        empty: $('empty'), toast: $('toast'), stats: $('statsPanel'),
        tl: $('tl'), bufs: $('bufs'), prog: $('prog'), tip: $('tip'), tipt: $('tipt'), pvv: $('pvv'),
        play: $('bPlay'), mute: $('bMute'), vol: $('vol'), time: $('time'),
        quality: $('quality'), speed: $('speed'), loop: $('bLoop')
    };

    // apply saved prefs to UI
    el.vol.value = prefs.muted ? 0 : prefs.volume;
    el.speed.value = String(prefs.rate);
    if (![...el.speed.options].some(o => o.value === String(prefs.rate))) el.speed.value = '1';
    el.loop.classList.toggle('on', prefs.loop);
    el.mute.innerHTML = prefs.muted ? I.mute : I.vol;

    /* ============================================================
       SMALL UI UTILITIES
    ============================================================ */
    let toastTimer = null;
    function toast(text) {
        el.toast.textContent = text;
        el.toast.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.toast.classList.remove('show'), 1100);
    }
    const setStatus = t => { el.badge.textContent = t; };
    const setLoading = on => stage.classList.toggle('loading', !!on);

    function wakeControls() {
        panel.classList.remove('idle');
        clearTimeout(S.idleTimer);
        S.idleTimer = setTimeout(() => {
            if (S.video && !S.video.paused) panel.classList.add('idle');
        }, CONFIG.idleHideMs);
    }
    panel.addEventListener('pointermove', wakeControls);
    panel.addEventListener('pointerdown', wakeControls);

    /* ============================================================
       DISCOVER VIDEOS
    ============================================================ */
    // stream links that the page itself writes into inline scripts (e.g. mediaDefinitions)
    function scanScripts() {
        const out = new Set();
        const re = /https?:(?:\\?\/){2}(?:[^"'\s\\<>]|\\\/|\\u0026)+?\.(?:m3u8|mpd)(?:[^"'\s\\<>]|\\\/|\\u0026)*/gi;
        try {
            document.querySelectorAll('script:not([src])').forEach(sc => {
                const t = sc.textContent;
                if (!t || t.length > 3e6 || !/m3u8|\.mpd/i.test(t)) return;
                (t.match(re) || []).forEach(m => {
                    out.add(m.replace(/\\\//g, '/').replace(/\\u0026/g, '&').replace(/&amp;/g, '&'));
                });
            });
        } catch (e) {}
        return [...out];
    }

    function scanVideos() {
        const found = [], seen = new Set();
        const add = (url, element, label, type = '', net = false) => {
            if (!url || seen.has(url) || !/^(https?:|blob:)/i.test(url)) return;
            seen.add(url);
            found.push({ url, element, label, type, net });
        };

        // currently attached original video stays in the list
        if (S.orig && S.cand) add(S.cand.url, S.orig, S.cand.label, S.cand.type);

        document.querySelectorAll('video').forEach((v, i) => {
            const cur = v.currentSrc || v.src;
            add(cur, v, `Page video ${i + 1}${cur.startsWith('blob:') ? ' (blob)' : ''}`);
            v.querySelectorAll('source').forEach(s => add(s.src, v, `Page video ${i + 1} source`, s.type));
        });

        document.querySelectorAll('a[href]').forEach(a => {
            if (isVideoURL(a.href)) add(a.href, null, (a.textContent || '').trim().slice(0, 40) || 'Video link');
        });

        // network streams: highest quality + master playlists first
        const qual = u => Number((u.match(/(\d{3,4})p/i) || [])[1]) || 0;
        const rank = u => qual(u) * 10 + (/master|manifest/i.test(u) ? 5 : 0);
        (() => { const scr = scanScripts(); S.diag = { net: sniffed.length, scr: scr.length }; return [...new Set([...sniffed, ...scr])]; })().sort((a, b) => rank(b) - rank(a)).forEach(u => {
            let name = u;
            try { name = new URL(u).pathname.split('/').filter(Boolean).slice(-2).join('/'); } catch (e) {}
            add(u, null, 'Network: ' + name.slice(-46), '', true);
        });

        return found;
    }

    function refreshSources() {
        S.candidates = scanVideos();
        const hasMaster = S.candidates.some(c => c.net && /master|manifest/i.test(c.url));
        if (hasMaster) {
            S.candidates = S.candidates.filter(c => {
                if (c.net && isStream(c.url) && !/master|manifest/i.test(c.url)) return false; // sub-playlists
                if (!c.net && c.url.startsWith('blob:')) return false;                         // live blob player
                return true;
            });
        }
        const dg = S.diag || { net: 0, scr: 0 };
        el.sources.innerHTML = `<option value="">Sources (${S.candidates.length}) · net ${dg.net} · script ${dg.scr}</option>`;
        S.candidates.forEach((c, i) => {
            const o = document.createElement('option');
            o.value = String(i);
            o.textContent = `${c.label} — ${isStream(c.url) ? 'Stream' : 'Video'}`;
            el.sources.appendChild(o);
        });
    }

    /* ============================================================
       LOAD / CLEAR PRELOADED DATA
    ============================================================ */
    function clearLoaded() {
        if (S.prefetchReq) {
            try { S.prefetchReq.abort(); } catch (e) {}
            S.prefetchReq = null;
        }
        if (S.blobURL) {
            URL.revokeObjectURL(S.blobURL);
            S.blobURL = null;
        }
        S.preloadText = '';
    }

    function prefetchWhole(url, vid) {
        if (typeof GM_xmlhttpRequest !== 'function') return;

        let aborted = false;
        const giveUp = msg => {
            aborted = true;
            try { S.prefetchReq && S.prefetchReq.abort(); } catch (e) {}
            S.prefetchReq = null;
            S.preloadText = msg;
            if (vid === S.video) setStatus(msg);
        };

        S.prefetchReq = GM_xmlhttpRequest({
            method: 'GET',
            url,
            responseType: 'blob',
            onprogress: r => {
                if (aborted || vid !== S.video) return;
                if (r.total > CONFIG.maxPrefetchBytes || r.loaded > CONFIG.maxPrefetchBytes) {
                    return giveUp('Direct (too large to preload)');
                }
                if (r.lengthComputable && r.total) {
                    S.preloadText = `Preloading ${(r.loaded / r.total * 100).toFixed(0)}%`;
                } else {
                    S.preloadText = `Preloading ${(r.loaded / 1048576).toFixed(0)} MB`;
                }
                setStatus(S.preloadText);
            },
            onload: r => {
                if (aborted || vid !== S.video || !r.response) return;

                const t = vid.currentTime, wasPaused = vid.paused, rate = vid.playbackRate;
                const oldBlob = S.blobURL;
                S.blobURL = URL.createObjectURL(r.response);

                vid.addEventListener('loadedmetadata', () => {
                    vid.currentTime = t;
                    vid.playbackRate = rate;
                    if (!wasPaused) vid.play().catch(() => {});
                }, { once: true });

                vid.src = S.blobURL;
                if (oldBlob) URL.revokeObjectURL(oldBlob);
                S.preloadText = 'Fully loaded (in memory)';
                setStatus('Fully loaded');
                toast('Fully preloaded');
            },
            onerror: () => giveUp('Direct (preload failed)'),
            ontimeout: () => giveUp('Direct (preload timed out)')
        });
    }

    /* ============================================================
       ENGINE TEARDOWN
    ============================================================ */
    function destroyEngines() {
        if (S.hls) { try { S.hls.destroy(); } catch (e) {} S.hls = null; }
        if (S.dash) { try { S.dash.reset(); } catch (e) {} S.dash = null; }
        el.quality.hidden = true;
        el.quality.innerHTML = '';
    }

    function restoreOriginal() {
        const v = S.orig;
        if (!v) return;
        const st = S.origState;
        v.style.cssText = st.style;
        v.controls = st.controls;
        v.loop = st.loop;
        v.volume = st.volume;
        v.muted = st.muted;
        v.playbackRate = st.rate;
        if (S.placeholder && S.placeholder.parentNode) S.placeholder.replaceWith(v);
        else v.remove();
        if (st.playing && !S.closing) v.play().catch(() => {});
        S.orig = null;
        S.placeholder = null;
        S.origState = null;
    }

    function teardown() {
        if (S.ac) { S.ac.abort(); S.ac = null; }
        destroyEngines();
        destroyPreview();
        clearLoaded();
        const v = S.video;
        if (v) {
            if (v === S.orig) {
                restoreOriginal();
            } else {
                v.pause();
                v.removeAttribute('src');
                v.load();
                v.remove();
            }
        }
        S.video = null;
        S.cand = null;
        setLoading(false);
    }

    /* ============================================================
       ATTACH VIDEO
    ============================================================ */
    // Keeps every downloaded HLS chunk (as Blobs) until the tab closes, so nothing watched is ever re-downloaded or lost
    function getCachedLoader(HlsLib) {
        if (S.loaderClass) return S.loaderClass;
        const Base = HlsLib.DefaultConfig && HlsLib.DefaultConfig.loader;
        if (!Base) return null;

        S.loaderClass = class CachedLoader extends Base {
            load(context, config, callbacks) {
                const isFrag = !!context.frag && context.responseType === 'arraybuffer';
                if (!isFrag) return super.load(context, config, callbacks);

                const key = context.url + '|' + (context.rangeStart ?? '') + '-' + (context.rangeEnd ?? '');
                const hit = S.hlsCache.get(key);

                if (hit) {
                    this._aborted = false;
                    hit.blob.arrayBuffer().then(buf => {
                        if (this._aborted) return;
                        const now = performance.now();
                        const st = this.stats;
                        st.loaded = st.total = hit.size;
                        st.loading.start = now - hit.dur;
                        st.loading.first = st.loading.start + hit.first;
                        st.loading.end = now;
                        callbacks.onSuccess({ url: context.url, data: buf }, st, context, null);
                    }).catch(() => {
                        S.hlsCache.delete(key);
                        super.load(context, config, callbacks);
                    });
                    return;
                }

                const done = callbacks.onSuccess;
                super.load(context, config, Object.assign({}, callbacks, {
                    onSuccess: (response, stats, ctx, nd) => {
                        try {
                            const data = response && response.data;
                            if (data instanceof ArrayBuffer) {
                                if (S.cacheBytes + data.byteLength <= CONFIG.maxCacheBytes) {
                                    S.hlsCache.set(key, {
                                        blob: new Blob([data]),
                                        size: data.byteLength,
                                        dur: (stats.loading.end - stats.loading.start) || 1,
                                        first: Math.max(0, (stats.loading.first - stats.loading.start) || 0)
                                    });
                                    S.cacheBytes += data.byteLength;
                                } else {
                                    S.cacheFull = true;
                                }
                            }
                        } catch (e) {}
                        done(response, stats, ctx, nd);
                    }
                }));
            }
            abort() {
                this._aborted = true;
                super.abort();
            }
        };
        return S.loaderClass;
    }

    function clearHlsCache() {
        S.hlsCache.clear();
        S.fragRanges.clear();
        S.curFrags = null;
        S.cacheBytes = 0;
        S.cacheFull = false;
    }

    function tryNextStream(cur) {
        if (!cur || !cur.net) return false;
        const list = S.candidates.filter(x => x.net && isStream(x.url));
        const next = list[list.findIndex(x => x.url === cur.url) + 1];
        if (!next) return false;
        S.resumeAt = S.video ? S.video.currentTime : 0;
        toast('Stream failed, trying next quality');
        setTimeout(() => attach(next), 0);
        return true;
    }

    function attach(c) {
        teardown();
        S.cand = c;
        S.curFrags = null;

        const url = c.url;
        const isBlob = url.startsWith('blob:');
        const mime = c.type || '';
        const isHLS = /mpegurl/i.test(mime) || /\.m3u8(?:$|[?#])/i.test(url);
        const isDASH = /dash\+xml/i.test(mime) || /\.mpd(?:$|[?#])/i.test(url);
        const useOriginal = !!(c.element && c.element.isConnected);

        // hand off from the page's own playing video (network streams only)
        let startAt = S.resumeAt || 0;
        S.resumeAt = 0;
        if (c.net && !useOriginal) {
            const pv = [...document.querySelectorAll('video')].find(x => !x.paused && x !== S.orig);
            if (pv) { startAt = pv.currentTime; pv.pause(); }
        }

        let v;
        if (useOriginal) {
            v = c.element;
            S.orig = v;
            S.origState = {
                style: v.style.cssText, controls: v.controls, loop: v.loop,
                volume: v.volume, muted: v.muted, rate: v.playbackRate, playing: !v.paused
            };
            S.placeholder = document.createComment('uvp-placeholder');
            v.parentNode.insertBefore(S.placeholder, v);
            stage.prepend(v);
            v.controls = false;
        } else {
            v = document.createElement('video');
            v.playsInline = true;
            v.preload = 'auto';
            stage.prepend(v);
        }
        v.style.cssText = 'width:100%;height:100%;object-fit:contain;max-height:100%;background:#000;';
        S.video = v;
        el.empty.hidden = true;

        // listeners (auto-removed via AbortController)
        S.ac = new AbortController();
        const on = (type, fn) => v.addEventListener(type, fn, { signal: S.ac.signal });
        on('play', () => { el.play.innerHTML = I.pause; wakeControls(); });
        on('pause', () => { el.play.innerHTML = I.play; panel.classList.remove('idle'); });
        on('ended', () => { el.play.innerHTML = I.play; panel.classList.remove('idle'); });
        on('waiting', () => setLoading(true));
        on('seeking', () => setLoading(true));
        on('playing', () => setLoading(false));
        on('canplay', () => setLoading(false));
        on('seeked', () => setLoading(false));
        on('error', () => { setLoading(false); setStatus('Playback error'); });
        on('volumechange', () => {
            prefs.volume = v.volume;
            prefs.muted = v.muted;
            savePrefs();
            el.vol.value = v.muted ? 0 : v.volume;
            el.mute.innerHTML = (v.muted || v.volume === 0) ? I.mute : I.vol;
        });
        on('ratechange', () => {
            prefs.rate = v.playbackRate;
            savePrefs();
            if ([...el.speed.options].some(o => Number(o.value) === v.playbackRate)) el.speed.value = String(v.playbackRate);
        });

        // apply prefs
        v.volume = prefs.volume;
        v.muted = prefs.muted;
        v.playbackRate = prefs.rate;
        v.loop = prefs.loop;

        // resume position (own player only)
        if (!useOriginal && !isBlob) {
            const saved = positions[posKey(url)];
            if (saved) {
                v.addEventListener('loadedmetadata', () => {
                    if (saved[0] < v.duration - 10) {
                        v.currentTime = saved[0];
                        toast('Resumed at ' + formatTime(saved[0]));
                    }
                }, { once: true });
            }
        }

        if (startAt > 1 && !useOriginal) {
            v.addEventListener('loadedmetadata', () => { v.currentTime = startAt; }, { once: true });
        }

        const HlsLib = typeof Hls !== 'undefined' ? Hls : window.Hls;
        const DashLib = typeof dashjs !== 'undefined' ? dashjs : window.dashjs;

        if (useOriginal) {
            setStatus(isBlob ? 'Page video (blob)' : 'Page video');
            if (S.origState.playing) v.play().catch(() => {});
        }
        else if (isHLS && HlsLib && HlsLib.isSupported()) {
            const CachedLoader = getCachedLoader(HlsLib);
            const hls = new HlsLib({
                ...(CachedLoader ? { loader: CachedLoader } : {}),
                maxBufferLength: CONFIG.maxBufferSeconds,
                maxMaxBufferLength: CONFIG.maxBufferSeconds,
                maxBufferSize: CONFIG.maxBufferSize,
                maxBufferHole: 0.5,
                backBufferLength: 60,                   // browser keeps 60s behind; older chunks stay in our own cache
                enableWorker: true
            });
            S.hls = hls;
            S.curFrags = S.fragRanges.get(url) || new Map();
            S.fragRanges.set(url, S.curFrags);
            hls.on(HlsLib.Events.FRAG_LOADED, (_, d) => {
                const f = d.frag;
                if (f && f.type === 'main' && f.sn !== 'initSegment' && !S.cacheFull) {
                    S.curFrags.set(f.level + ':' + f.sn, [f.start, f.start + f.duration]);
                }
            });
            hls.loadSource(url);
            hls.attachMedia(v);

            hls.on(HlsLib.Events.MANIFEST_PARSED, () => {
                if (hls.levels && hls.levels.length > 1) {
                    el.quality.innerHTML = '<option value="-1">Auto</option>' +
                        hls.levels.map((l, i) =>
                            `<option value="${i}">${l.height ? l.height + 'p' : Math.round(l.bitrate / 1000) + 'k'}</option>`
                        ).join('');
                    el.quality.hidden = false;
                }
                v.play().catch(() => {});
            });

            let fatalNet = 0, fatalMedia = 0;
            hls.on(HlsLib.Events.ERROR, (_, data) => {
                if (!data.fatal) return;
                if (data.type === HlsLib.ErrorTypes.NETWORK_ERROR && ++fatalNet <= 2) hls.startLoad();
                else if (data.type === HlsLib.ErrorTypes.MEDIA_ERROR && ++fatalMedia <= 2) hls.recoverMediaError();
                else if (!tryNextStream(c)) setStatus('HLS error: ' + (data.details || data.type));
            });
            setStatus('HLS stream');
        }
        else if (isHLS && v.canPlayType('application/vnd.apple.mpegurl')) {
            v.src = url;
            v.play().catch(() => {});
            setStatus('HLS (native)');
        }
        else if (isDASH && DashLib) {
            const dash = DashLib.MediaPlayer().create();
            S.dash = dash;
            const B = CONFIG.dashBufferSeconds;
            dash.updateSettings({
                streaming: {
                    buffer: {
                        bufferTimeDefault: B,
                        bufferTimeAtTopQuality: B,
                        bufferTimeAtTopQualityLongForm: B,
                        stableBufferTime: B,
                        bufferToKeep: CONFIG.keepBackSeconds
                    }
                }
            });
            dash.on(DashLib.MediaPlayer.events.STREAM_INITIALIZED, () => {
                try {
                    const list = dash.getBitrateInfoListFor('video') || [];
                    if (list.length > 1) {
                        el.quality.innerHTML = '<option value="-1">Auto</option>' +
                            list.map(q => `<option value="${q.qualityIndex}">${q.height ? q.height + 'p' : Math.round(q.bitrate / 1000) + 'k'}</option>`).join('');
                        el.quality.hidden = false;
                    }
                } catch (e) {}
            });
            dash.initialize(v, url, true);
            setStatus('DASH stream');
        }
        else if (isHLS || isDASH) {
            setStatus('Stream engine unavailable');
            setLoading(false);
        }
        else {
            v.src = url;
            v.load();
            v.play().catch(() => {});
            setStatus('Direct playback');
            if (!isBlob) prefetchWhole(url, v);
        }

        const idx = S.candidates.findIndex(x => x.url === c.url);
        el.sources.value = idx >= 0 ? String(idx) : '';

        updateUI();
        startTimer();
        wakeControls();
    }

    /* ============================================================
       OPEN / CLOSE
    ============================================================ */
    function findPageVideo() {
        let best = null, score = 0;
        document.querySelectorAll('video').forEach(v => {
            const r = v.getBoundingClientRect();
            if (r.width < 200 || r.height < 110) return;
            const cs = getComputedStyle(v);
            if (cs.visibility === 'hidden' || cs.display === 'none') return;
            const sc = r.width * r.height * ((v.currentSrc || v.src) ? 4 : 1);
            if (sc > score) { score = sc; best = { v, r }; }
        });
        return best;
    }

    function mediaPresent() {
        if (sniffed.some(isStream)) return true;
        let found = false;
        document.querySelectorAll('video').forEach(v => {
            if (found || !(v.currentSrc || v.src)) return;
            const r = v.getBoundingClientRect();
            if (r.width >= 200 && r.height >= 110) found = true;
        });
        return found;
    }

    function updateLauncher() { el.launch.hidden = S.open || !S.hasMedia; }

    function dockToPage() {
        const f = findPageVideo();
        if (!f || mobileMQ.matches) { S.dockEl = null; S.dockSize = null; centerPanel(); return; }
        S.dockEl = f.v;
        const w = Math.round(Math.min(Math.max(340, f.r.width), window.innerWidth));
        const h = Math.round(Math.max(240, f.r.height));
        panel.style.width = w + 'px';
        panel.style.height = h + 'px';
        panel.style.left = Math.round(f.r.left + window.scrollX) + 'px';
        panel.style.top = Math.round(f.r.top + window.scrollY) + 'px';
        S.dockSize = { w, h };
        S.positioned = true;
    }

    function centerPanel() {
        const r = panel.getBoundingClientRect();
        panel.style.left = Math.max(0, window.scrollX + (window.innerWidth - r.width) / 2) + 'px';
        panel.style.top = Math.max(0, window.scrollY + (window.innerHeight - r.height) / 2) + 'px';
        S.positioned = true;
    }

    function openPlayer() {
        S.open = true;
        panel.classList.add('active');
        updateLauncher();
        S.userMoved = false;
        dockToPage();

        refreshSources();
        const pageVid = S.candidates.find(c => c.element);
        const bestStream = S.candidates.find(c => c.net && isStream(c.url));
        if (pageVid && pageVid.url.startsWith('blob:')) {
            if (bestStream) {
                attach(bestStream);
            } else {
                setStatus('No stream found');
                el.empty.querySelector('p').textContent =
                    'This page uses a protected blob stream. Press play on the page, wait 2-3 seconds, then press the refresh button and pick a Network source.';
                toast('No stream detected yet');
            }
        } else if (pageVid) {
            attach(pageVid);
        }
    }

    function closePlayer() {
        S.closing = true;
        S.open = false;

        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        if (S.video) {
            savePosition(S.cand && S.cand.url, S.video.currentTime, S.video.duration);
            S.video.pause();
        }

        clearInterval(S.statsTimer);
        clearTimeout(S.idleTimer);
        teardown();

        panel.classList.remove('active', 'max');
        updateLauncher();
        el.empty.hidden = false;
        setStatus('Idle');
        el.prog.style.width = '0';
        el.bufs.innerHTML = '';
        S.bufHTML = '';
        el.time.textContent = '0:00 / 0:00';
        el.play.innerHTML = I.play;
        S.closing = false;
    }

    (() => {
        const L = el.launch;
        const place = (x, y) => {
            x = clamp(x, 0, window.innerWidth - 40);
            y = clamp(y, 0, window.innerHeight - 40);
            L.style.left = x + 'px'; L.style.top = y + 'px';
            L.style.right = 'auto'; L.style.bottom = 'auto';
        };
        const saved = store.get('launchPos', null);
        if (saved && Number.isFinite(saved.x)) place(saved.x, saved.y);

        let st = null;
        L.addEventListener('pointerdown', e => {
            if (e.button !== 0) return;
            const r = L.getBoundingClientRect();
            st = { dx: e.clientX - r.left, dy: e.clientY - r.top, sx: e.clientX, sy: e.clientY, moved: false };
            L.setPointerCapture(e.pointerId);
        });
        L.addEventListener('pointermove', e => {
            if (!st) return;
            if (!st.moved && Math.hypot(e.clientX - st.sx, e.clientY - st.sy) < 5) return;
            st.moved = true;
            place(e.clientX - st.dx, e.clientY - st.dy);
        });
        L.addEventListener('pointerup', () => {
            if (!st) return;
            const moved = st.moved;
            st = null;
            if (moved) {
                const r = L.getBoundingClientRect();
                store.set('launchPos', { x: r.left, y: r.top });
            } else {
                openPlayer();
            }
        });
        L.addEventListener('pointercancel', () => { st = null; });
        window.addEventListener('resize', () => {
            if (L.hidden || !L.style.left) return;
            const r = L.getBoundingClientRect();
            place(r.left, r.top);
        });
    })();
    $('bClose').onclick = closePlayer;
    $('bRefresh').onclick = () => { refreshSources(); toast('Sources refreshed'); };

    el.sources.onchange = e => {
        const c = S.candidates[Number(e.target.value)];
        if (e.target.value !== '' && c) attach(c);
    };


    /* ============================================================
       PLAYBACK CONTROLS
    ============================================================ */
    function seek(sec) {
        const v = S.video;
        if (!v || !Number.isFinite(v.duration)) return;
        v.currentTime = clamp(v.currentTime + sec, 0, v.duration);
        toast((sec > 0 ? '+' : '−') + Math.abs(sec) + 's');
    }
    function togglePlay() {
        const v = S.video;
        if (!v) return;
        if (v.paused) v.play().catch(() => {}); else v.pause();
    }
    function toggleFullscreen() {
        if (!document.fullscreenElement) panel.requestFullscreen?.().catch(() => {});
        else document.exitFullscreen?.();
    }
    function setVolume(x) {
        const v = S.video;
        prefs.volume = clamp(x, 0, 1);
        prefs.muted = prefs.volume === 0;
        savePrefs();
        el.vol.value = prefs.volume;
        if (v) { v.volume = prefs.volume; v.muted = prefs.muted; }
        el.mute.innerHTML = prefs.muted ? I.mute : I.vol;
    }
    function toggleMute() {
        const v = S.video;
        prefs.muted = !prefs.muted;
        savePrefs();
        if (v) v.muted = prefs.muted;
        el.mute.innerHTML = prefs.muted ? I.mute : I.vol;
        el.vol.value = prefs.muted ? 0 : prefs.volume;
    }
    async function togglePiP() {
        const v = S.video;
        if (!v) return;
        try {
            if (document.pictureInPictureElement) await document.exitPictureInPicture();
            else await v.requestPictureInPicture();
        } catch (e) { toast('PiP unavailable'); }
    }
    function stepSpeed(dir) {
        const opts = [...el.speed.options].map(o => Number(o.value));
        const cur = S.video ? S.video.playbackRate : prefs.rate;
        let i = opts.findIndex(x => x >= cur - 0.001);
        if (i < 0) i = opts.length - 1;
        i = clamp(i + dir, 0, opts.length - 1);
        el.speed.value = String(opts[i]);
        el.speed.onchange();
        toast(opts[i] + 'x');
    }

    el.play.onclick = togglePlay;
    $('bBack').onclick = () => seek(-CONFIG.seekSeconds);
    $('bFwd').onclick = () => seek(CONFIG.seekSeconds);
    el.mute.onclick = toggleMute;
    el.vol.oninput = e => setVolume(Number(e.target.value));
    $('bFs').onclick = toggleFullscreen;
    $('bPip').onclick = togglePiP;
    $('bMax').onclick = () => panel.classList.toggle('max');
    $('bStats').onclick = () => {
        el.stats.classList.toggle('visible');
        $('bStats').classList.toggle('on');
    };
    el.loop.onclick = () => {
        prefs.loop = !prefs.loop;
        savePrefs();
        if (S.video) S.video.loop = prefs.loop;
        el.loop.classList.toggle('on', prefs.loop);
        toast(prefs.loop ? 'Loop on' : 'Loop off');
    };
    el.speed.onchange = () => {
        const r = Number(el.speed.value);
        prefs.rate = r;
        savePrefs();
        if (S.video) S.video.playbackRate = r;
    };
    el.quality.onchange = () => {
        const q = Number(el.quality.value);
        if (S.hls) {
            S.hls.currentLevel = q;
        } else if (S.dash) {
            try {
                S.dash.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: q === -1 } } } });
                if (q !== -1) S.dash.setQualityFor('video', q);
            } catch (e) {}
        }
        toast(el.quality.selectedOptions[0].textContent);
    };

    // click / double-tap on the video surface
    let clickTimer = null, lastClick = 0;
    stage.addEventListener('click', e => {
        if (e.target.closest('#controls') || !S.video) return;
        const now = Date.now();
        const rect = stage.getBoundingClientRect();
        const x = (e.clientX - rect.left) / rect.width;

        if (now - lastClick < 300) {
            clearTimeout(clickTimer);
            lastClick = 0;
            if (x < 0.33) seek(-CONFIG.seekSeconds);
            else if (x > 0.67) seek(CONFIG.seekSeconds);
            else toggleFullscreen();
        } else {
            lastClick = now;
            clickTimer = setTimeout(togglePlay, 260);
        }
    });

    /* ============================================================
       TIMELINE (click + drag scrub + hover time)
    ============================================================ */
    /* ---- hover preview (second muted video, lowest quality) ---- */
    const pvv = el.pvv;
    let pvTimer = null;

    function destroyPreview() {
        clearTimeout(pvTimer);
        if (S.pvHls) { try { S.pvHls.destroy(); } catch (e) {} S.pvHls = null; }
        S.pvFor = null;
        try { pvv.pause(); pvv.removeAttribute('src'); pvv.load(); } catch (e) {}
        pvv.hidden = true;
    }

    function ensurePreview() {
        const c = S.cand, v = S.video;
        if (!c || !v || v === S.orig || S.pvFor === c.url) return;
        destroyPreview();
        const url = c.url;
        const HlsLib = typeof Hls !== 'undefined' ? Hls : window.Hls;

        if (/\.m3u8(?:$|[?#])/i.test(url) && HlsLib && HlsLib.isSupported()) {
            const h = new HlsLib({
                maxBufferLength: 2, maxMaxBufferLength: 4, backBufferLength: 5,
                enableWorker: false, startLevel: 0
            });
            h.on(HlsLib.Events.MANIFEST_PARSED, () => { try { h.currentLevel = 0; } catch (e) {} });
            h.on(HlsLib.Events.ERROR, (_, d) => { if (d.fatal) destroyPreview(); });
            h.loadSource(url);
            h.attachMedia(pvv);
            S.pvHls = h;
        } else if (!isStream(url) && !url.startsWith('blob:')) {
            pvv.src = S.blobURL || url;
        } else {
            return;
        }
        S.pvFor = url;
        pvv.muted = true;
        pvv.hidden = false;
    }

    function previewAt(t) {
        if (pvv.hidden || !S.pvFor) return;
        clearTimeout(pvTimer);
        pvTimer = setTimeout(() => { try { pvv.currentTime = t; } catch (e) {} }, 90);
    }

    el.tl.addEventListener('pointerenter', ensurePreview);

    let scrubbing = false;
    const ratioFrom = e => {
        const r = el.tl.getBoundingClientRect();
        return clamp((e.clientX - r.left) / r.width, 0, 1);
    };
    const scrubTo = e => {
        const v = S.video;
        if (v && Number.isFinite(v.duration)) {
            const p = ratioFrom(e);
            v.currentTime = p * v.duration;
            el.prog.style.width = p * 100 + '%';
        }
    };
    el.tl.addEventListener('pointerdown', e => {
        scrubbing = true;
        el.tl.setPointerCapture(e.pointerId);
        scrubTo(e);
    });
    el.tl.addEventListener('pointermove', e => {
        const v = S.video;
        const p = ratioFrom(e);
        const rr = el.tl.getBoundingClientRect();
        el.tip.style.left = clamp(p * rr.width, 92, Math.max(92, rr.width - 92)) + 'px';
        const t = v && Number.isFinite(v.duration) ? p * v.duration : 0;
        el.tipt.textContent = formatTime(t);
        previewAt(t);
        if (scrubbing) scrubTo(e);
    });
    const endScrub = () => { scrubbing = false; };
    el.tl.addEventListener('pointerup', endScrub);
    el.tl.addEventListener('pointercancel', endScrub);

    /* ============================================================
       UI UPDATE + STATS
    ============================================================ */
    function bufferInfo(v) {
        const t = v.currentTime;
        const b = v.buffered;
        for (let i = 0; i < b.length; i++) {
            if (b.start(i) <= t + 0.1 && b.end(i) >= t) return { end: b.end(i), ahead: b.end(i) - t };
        }
        return { end: t, ahead: 0 };
    }

    function updateUI() {
        const v = S.video;
        if (!v) return;
        const d = v.duration, t = v.currentTime;
        const hasDur = Number.isFinite(d) && d > 0;
        const buf = bufferInfo(v);

        if (!scrubbing) el.prog.style.width = (hasDur ? clamp(t / d * 100, 0, 100) : 0) + '%';
        if (hasDur) {
            const ranges = [];
            const b = v.buffered;
            for (let i = 0; i < b.length; i++) ranges.push([b.start(i), b.end(i)]);
            if (S.curFrags) S.curFrags.forEach(r => ranges.push(r));
            ranges.sort((x, y) => x[0] - y[0]);
            const merged = [];
            for (const r of ranges) {
                const last = merged[merged.length - 1];
                if (last && r[0] <= last[1] + 0.3) last[1] = Math.max(last[1], r[1]);
                else merged.push([r[0], r[1]]);
            }
            let html = '';
            for (const [st, en] of merged) {
                const l = clamp(st / d * 100, 0, 100);
                const w = clamp((en - st) / d * 100, 0, 100 - l);
                if (w > 0.05) html += `<i style="left:${l.toFixed(2)}%;width:${w.toFixed(2)}%"></i>`;
            }
            if (html !== S.bufHTML) { S.bufHTML = html; el.bufs.innerHTML = html; }
        } else if (S.bufHTML) {
            S.bufHTML = '';
            el.bufs.innerHTML = '';
        }
        el.time.textContent = `${formatTime(t)} / ${formatTime(d)}`;

        if (el.stats.classList.contains('visible')) {
            const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
            el.stats.innerHTML =
                `Status: <span>${el.badge.textContent}</span><br>` +
                `Buffer ahead: <span>${buf.ahead.toFixed(1)}s</span><br>` +
                `Resolution: <span>${v.videoWidth || '?'} × ${v.videoHeight || '?'}</span><br>` +
                `Ready state: <span>${v.readyState}</span><br>` +
                (q ? `Dropped frames: <span>${q.droppedVideoFrames}/${q.totalVideoFrames}</span><br>` : '') +
                (S.hls ? `HLS bandwidth: <span>${Math.round((S.hls.bandwidthEstimate || 0) / 1000)} kbps</span><br>` : '') +
                (S.hlsCache.size ? `Cached: <span>${(S.cacheBytes / 1048576).toFixed(0)} MB${S.cacheFull ? ' (full)' : ''}</span><br>` : '') +
                (S.preloadText ? `Preload: <span>${S.preloadText}</span>` : '');
        }

        const now = Date.now();
        if (now - lastPosSave > 5000 && !v.paused && S.cand) {
            lastPosSave = now;
            if (v !== S.orig) savePosition(S.cand.url, t, d);
        }
    }

    function startTimer() {
        clearInterval(S.statsTimer);
        S.statsTimer = setInterval(() => { if (S.open) updateUI(); }, 400);
    }

    /* ============================================================
       DRAG HEADER
    ============================================================ */
    const mobileMQ = window.matchMedia('(max-width:650px)');
    let drag = null;
    head.addEventListener('pointerdown', e => {
        if (e.button !== 0 || e.target.closest('button,select') || mobileMQ.matches ||
            panel.classList.contains('max') || document.fullscreenElement) return;
        const r = panel.getBoundingClientRect();
        drag = { x: e.clientX - r.left, y: e.clientY - r.top };
        S.userMoved = true;
        head.setPointerCapture(e.pointerId);
    });
    head.addEventListener('pointermove', e => {
        if (!drag) return;
        panel.style.left = clamp(e.clientX - drag.x + window.scrollX, 0, Math.max(0, document.documentElement.scrollWidth - panel.offsetWidth)) + 'px';
        panel.style.top = clamp(e.clientY - drag.y + window.scrollY, 0, Math.max(0, document.documentElement.scrollHeight - panel.offsetHeight)) + 'px';
    });
    const endDrag = () => { drag = null; };
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);
    head.addEventListener('dblclick', e => { if (!e.target.closest('button,select')) panel.classList.toggle('max'); });

    window.addEventListener('resize', () => {
        if (!S.open || S.userMoved || panel.classList.contains('max') || document.fullscreenElement) return;
        if (S.dockEl && S.dockEl.isConnected && S.dockEl !== S.orig) dockToPage();
    });

    new ResizeObserver(() => {
        if (!S.dockSize || !S.open) return;
        if (Math.abs(panel.offsetWidth - S.dockSize.w) > 3 || Math.abs(panel.offsetHeight - S.dockSize.h) > 3) S.userMoved = true;
    }).observe(panel);

    /* ============================================================
       KEYBOARD
    ============================================================ */
    document.addEventListener('keydown', e => {
        if (!S.open) {
            if (e.altKey && e.key.toLowerCase() === 'p') { e.preventDefault(); openPlayer(); }
            return;
        }

        const t = e.composedPath()[0];
        if (t && t.matches && t.matches('input,select,textarea')) {
            if (e.key === 'Escape') t.blur();
            return;
        }
        if (e.ctrlKey || e.metaKey) return;

        const v = S.video;
        let handled = true;

        switch (e.key) {
            case ' ': case 'k': case 'K': togglePlay(); break;
            case 'ArrowLeft': seek(-5); break;
            case 'ArrowRight': seek(5); break;
            case 'j': case 'J': seek(-10); break;
            case 'l': case 'L': seek(10); break;
            case 'ArrowUp': setVolume((v ? v.volume : prefs.volume) + 0.05); toast('Volume ' + Math.round(prefs.volume * 100) + '%'); break;
            case 'ArrowDown': setVolume((v ? v.volume : prefs.volume) - 0.05); toast('Volume ' + Math.round(prefs.volume * 100) + '%'); break;
            case 'm': case 'M': toggleMute(); break;
            case 'f': case 'F': toggleFullscreen(); break;
            case 'i': case 'I': togglePiP(); break;
            case '<': stepSpeed(-1); break;
            case '>': stepSpeed(1); break;
            case ',':
                if (v) { v.pause(); v.currentTime = Math.max(0, v.currentTime - CONFIG.frameStep); }
                break;
            case '.':
                if (v) { v.pause(); v.currentTime += CONFIG.frameStep; }
                break;
            case 'Escape':
                if (!document.fullscreenElement) closePlayer();
                break;
            default:
                if (e.key >= '0' && e.key <= '9' && v && Number.isFinite(v.duration)) {
                    v.currentTime = v.duration * Number(e.key) / 10;
                } else handled = false;
        }

        if (handled) { e.preventDefault(); e.stopPropagation(); }
    }, true);

    /* ============================================================
       CLEANUP WHEN PAGE / BROWSER CLOSES
    ============================================================ */
    const finalCleanup = () => {
        if (S.video && S.cand && S.video !== S.orig) savePosition(S.cand.url, S.video.currentTime, S.video.duration);
        clearLoaded();
        clearHlsCache();
        destroyEngines();
    };
    window.addEventListener('pagehide', finalCleanup);
    window.addEventListener('beforeunload', finalCleanup);

    // clicks on the control bar must never reach the stage (it toggles play/pause)
    $('controls').addEventListener('click', e => e.stopPropagation());
    // let selects / sliders lose focus after use so the bars can auto-hide and shortcuts keep working
    shadow.addEventListener('change', e => { if (e.target && e.target.blur) e.target.blur(); });

    // show the launcher only when the page has a video or a detected stream
    S.hasMedia = mediaPresent();
    updateLauncher();
    setInterval(() => {
        if (document.hidden) return;
        const m = mediaPresent();
        if (m !== S.hasMedia) { S.hasMedia = m; updateLauncher(); }
    }, 1500);

    console.log('[Universal Video Player Pro] v' + VERSION + ' ready (Alt+P to open).');
})();