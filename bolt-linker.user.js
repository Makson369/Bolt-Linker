// ==UserScript==
// @name         Bolt Linker v36.8 (Stable + Choice Fix)
// @namespace    http://tampermonkey.net/
// @version      36.8
// @description  Пошук Bolt-ресторану за ID інтеграції + кнопка «B» біля полів з ID (Choice CRM, нова адмінка).
// @author       Dolonin
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_openInTab
// @grant        GM_setClipboard
// @run-at       document-end
// @connect      docs.google.com
// @connect      googleusercontent.com
// @homepageURL  https://github.com/Makson369/bolt-linker
// @updateURL    https://raw.githubusercontent.com/Makson369/bolt-linker/main/bolt-linker.user.js
// @downloadURL  https://raw.githubusercontent.com/Makson369/bolt-linker/main/bolt-linker.user.js
// ==/UserScript==

/*
 * 36.8: помітний скролбар у списку бази.
 * 36.7:
 *  - Кнопка «B» знову з'являється: підтримка нових полів TextField_module_* (Store address ID тощо).
 *  - Кнопка оновлюється/зникає, коли значення поля змінюється (SPA перевикористовує поля).
 *  - Нормальний CSV-парсер (коми й лапки в назвах не ламають рядки).
 *  - Дані з таблиці виводяться як текст, не як HTML (без XSS).
 *  - Кеш бази 5 хв замість запиту на кожній сторінці; «Sync Now» оновлює примусово.
 *  - Обробка помилок мережі, панель лише у верхньому фреймі, без дублів в iframe.
 *  - Анти-зум враховує масштабування Windows (125/150%) і не зменшує панель даремно.
 */

(function () {
    'use strict';

    const CSV_URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vRbXy7CT_U_xRH-zYCuJzT4ZhHDYXs7qsnFh5iBfUb9DQvx_CQHS2Eh9sadrwqvMFykbPeOMuJrkdRG/pub?output=csv';
    const EDIT_URL = 'https://docs.google.com/spreadsheets/d/1-Jh2UkWE3vU4PplksiMQhnajTDiw4BLvRjUdX0vul80/edit?gid=174559898#gid=174559898&range=A1009';
    const BOLT_BASE_URL = 'https://food.bolt.eu/uk-ua/158-kyiv/p/';

    const CACHE_TTL = 5 * 60 * 1000;
    const SCAN_MS = 1000;
    const IS_TOP = window.top === window.self;

    // Обгортки полів, біля яких ставиться кнопка «B».
    // place: 'after' — окремим елементом одразу після обгортки, 'inside' — останнім дочірнім.
    const TARGETS = [
        { sel: '[class*="TextField_module_root"]', place: 'after' },   // нова адмінка (Store address ID)
        { sel: '[class*="TextFieldAInputWrapper"]', place: 'inside' }, // стара адмінка
        { sel: '.form__input-container', place: 'inside' },            // Choice CRM, атрибути розмови
    ];

    let fullData = [];
    let byIntegrId = new Map();
    let loadedStamp = -1;
    let currentMatches = [];

    // ---------- утиліти ----------

    function h(tag, props = {}, children = []) {
        const e = document.createElement(tag);
        for (const [k, v] of Object.entries(props)) {
            if (k === 'style') e.style.cssText = v;
            else if (k === 'text') e.textContent = v;
            else e[k] = v;
        }
        for (const c of [].concat(children)) {
            if (c) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
        }
        return e;
    }

    // Зум сторінки. outer/inner дає приблизну оцінку (без масштабування ОС),
    // devicePixelRatio — точне значення, але з множником масштабування Windows.
    // Беремо зум = DPR / scale, найближчий до оцінки.
    const OS_SCALES = [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3];
    function getZoomComp() {
        const dpr = window.devicePixelRatio || 1;
        // Бічні панелі (DevTools збоку) збільшують лише ширину, тулбари — лише висоту; зум — обидві.
        const w = (window.outerWidth && window.innerWidth) ? window.outerWidth / window.innerWidth : 1;
        const hgt = (window.outerHeight && window.innerHeight) ? window.outerHeight / window.innerHeight : 1;
        const est = Math.min(w, hgt);
        let best = 1, bestDiff = Infinity;
        for (const s of OS_SCALES) {
            const z = dpr / s;
            const d = Math.abs(Math.log(z / est));
            if (d < bestDiff) { bestDiff = d; best = z; }
        }
        return 1 / best;
    }

    // ---------- дані ----------

    function parseCSVRows(text) {
        const rows = [];
        let row = [], field = '', inQuotes = false;
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (inQuotes) {
                if (c === '"') {
                    if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
                } else field += c;
            } else if (c === '"') inQuotes = true;
            else if (c === ',') { row.push(field); field = ''; }
            else if (c === '\n' || c === '\r') {
                if (c === '\r' && text[i + 1] === '\n') i++;
                row.push(field); rows.push(row); row = []; field = '';
            } else field += c;
        }
        if (field !== '' || row.length) { row.push(field); rows.push(row); }
        return rows;
    }

    // Заголовок таблиці: "Integration ID", "id", "integration_id"... Справжні ID без пробілів.
    const isHeaderId = (s) => /\s/.test(s) || /^(id|integr\w*)$/i.test(s);

    function parseCSV(text) {
        const data = [];
        for (const cols of parseCSVRows(text)) {
            // У таблиці трапляються числа з роздільником тисяч ("160,673") — лишаємо тільки ID.
            const restId = (cols[0] || '').replace(/[\s,. ]/g, '') || '---';
            const integrId = (cols[1] || '').trim();
            const name = (cols[2] || '').trim();
            if (integrId.length > 3 && name.length > 1 && !isHeaderId(integrId)) {
                data.push({ restId, integrId, name });
            }
        }
        return data;
    }

    function setData(data, stamp) {
        fullData = data;
        byIntegrId = new Map();
        for (const it of data) {
            if (it.restId !== '---' && !byIntegrId.has(it.integrId)) byIntegrId.set(it.integrId, it);
        }
        loadedStamp = stamp;
    }

    function loadCache() {
        let data = [];
        try { data = JSON.parse(GM_getValue('boltFullData', '[]')); } catch (e) { /* битий кеш */ }
        setData(Array.isArray(data) ? data : [], GM_getValue('lastUpdate', 0));
    }

    function fetchCloudData() {
        setStatus('Syncing...');
        GM_xmlhttpRequest({
            method: 'GET',
            url: CSV_URL + '&t=' + Date.now(),
            timeout: 15000,
            onload: (r) => {
                if (r.status !== 200) return setStatus(`Помилка ${r.status}`, true);
                const data = parseCSV(r.responseText || '');
                if (!data.length) return setStatus('Порожня таблиця', true);
                const now = Date.now();
                GM_setValue('boltFullData', JSON.stringify(data));
                GM_setValue('lastUpdate', now);
                setData(data, now);
                setStatus();
                scan();
            },
            onerror: () => setStatus('Немає зв\'язку', true),
            ontimeout: () => setStatus('Таймаут', true),
        });
    }

    function handleBoltLink(restId) {
        if (!restId || restId === '---') return;
        const url = BOLT_BASE_URL + encodeURIComponent(restId);
        try {
            GM_setClipboard(url, 'text');
        } catch (e) {
            if (navigator.clipboard) navigator.clipboard.writeText(url).catch(() => {});
        }
        GM_openInTab(url, { active: true });
    }

    // ---------- кнопка «B» біля полів ----------

    function createBtn(place) {
        const btn = h('span', {
            text: 'B',
            style: 'background:#34d399; color:black; font-size:10px; font-weight:bold; width:18px; height:18px; border-radius:4px; display:inline-flex; align-items:center; justify-content:center; cursor:pointer; border:1px solid #222; flex-shrink:0; vertical-align:middle; font-family:sans-serif; user-select:none;'
                + (place === 'after' ? 'margin-right:8px;' : 'margin-left:6px;'),
        });
        btn.setAttribute('data-bolt-btn', '1');
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            handleBoltLink(btn.dataset.restId);
        });
        return btn;
    }

    function findBtn(wrapper, place) {
        if (place === 'after') {
            const next = wrapper.nextElementSibling;
            return next && next.hasAttribute('data-bolt-btn') ? next : null;
        }
        return wrapper.querySelector(':scope > [data-bolt-btn]');
    }

    function syncButton(wrapper, place) {
        const input = wrapper.querySelector('input');
        if (!input) return;
        const found = byIntegrId.get((input.value || '').trim());
        let btn = findBtn(wrapper, place);
        if (!found) {
            if (btn) btn.remove();
            return;
        }
        if (!btn) {
            btn = createBtn(place);
            if (place === 'after') wrapper.after(btn); else wrapper.appendChild(btn);
        }
        if (btn.dataset.restId !== found.restId) {
            btn.dataset.restId = found.restId;
            btn.title = `${found.name} → Bolt ${found.restId}`;
        }
    }

    function scan() {
        // Підхоплюємо оновлення бази з інших вкладок / верхнього фрейму.
        const stamp = GM_getValue('lastUpdate', 0);
        if (stamp !== loadedStamp) { loadCache(); setStatus(); }
        const seen = new Set();
        for (const t of TARGETS) {
            document.querySelectorAll(t.sel).forEach((w) => {
                if (seen.has(w)) return;
                seen.add(w);
                syncButton(w, t.place);
            });
        }
    }

    // ---------- панель (лише верхній фрейм) ----------

    let statusEl = null;

    function setStatus(msg, isError) {
        if (!statusEl) return;
        statusEl.textContent = msg ? `${msg} · база: ${fullData.length}` : `БАЗА: ${fullData.length} ID`;
        statusEl.style.color = isError ? '#f87171' : '#34d399';
    }

    function applyAntiZoom(el, isCenter) {
        const k = getZoomComp();
        if (isCenter && !el.dataset.dragged) {
            el.style.transform = `translate(-50%, -50%) scale(${k})`;
            el.style.transformOrigin = 'center center';
        } else {
            el.style.transform = `scale(${k})`;
            el.style.transformOrigin = isCenter ? 'top left' : 'top right';
        }
    }

    function makeDraggable(el, handle) {
        handle.addEventListener('mousedown', (e) => {
            if (e.target.closest('[data-nodrag]')) return;
            e.preventDefault();
            const r = el.getBoundingClientRect();
            el.dataset.dragged = '1';
            el.style.transformOrigin = 'top left';
            el.style.transform = `scale(${getZoomComp()})`;
            el.style.left = r.left + 'px';
            el.style.top = r.top + 'px';
            const dx = e.clientX - r.left, dy = e.clientY - r.top;
            const move = (ev) => { el.style.left = (ev.clientX - dx) + 'px'; el.style.top = (ev.clientY - dy) + 'px'; };
            const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
            document.addEventListener('mousemove', move);
            document.addEventListener('mouseup', up);
        });
    }

    function buildUI() {
        const inputStyle = 'width:100%; padding:10px; background:#2a2a2a; border:1px solid #444; color:white; border-radius:8px; outline:none; font-size:13px; box-sizing:border-box;';

        // Помітний скролбар на темному фоні (Chrome/Edge — ::-webkit-scrollbar, Firefox — scrollbar-color).
        document.head.appendChild(h('style', { text: `
            .bolt-scroll { scrollbar-width: thin; scrollbar-color: #5a5a5a transparent; }
            .bolt-scroll::-webkit-scrollbar { width: 10px; }
            .bolt-scroll::-webkit-scrollbar-track { background: transparent; }
            .bolt-scroll::-webkit-scrollbar-thumb { background: #5a5a5a; border-radius: 5px; border: 2px solid #1e1e1e; }
            .bolt-scroll::-webkit-scrollbar-thumb:hover { background: #34d399; }
        ` }));

        // --- перегляд усієї бази ---
        let viewer = null, viewerList = null, viewerSearch = null;

        const renderViewerList = (filter = '') => {
            const f = filter.toLowerCase();
            const frag = document.createDocumentFragment();
            let n = 0;
            for (const item of fullData) {
                if (f && !item.integrId.toLowerCase().includes(f) && !item.name.toLowerCase().includes(f)) continue;
                n++;
                const empty = item.restId === '---';
                const row = h('div', { style: `padding:10px 0; border-bottom:1px solid #2a2a2a; display:flex; align-items:center; cursor:${empty ? 'default' : 'pointer'};` }, [
                    h('span', { style: 'color:#666; font-size:12px; width:40px; flex-shrink:0;', text: n + '.' }),
                    h('div', { style: 'flex:1; display:flex; flex-direction:column; min-width:0;' }, [
                        h('span', { style: `font-weight:bold; font-size:14px; color:${empty ? '#888' : '#fff'};`, text: item.name }),
                        h('span', { style: 'font-size:11px; color:#666;', text: item.integrId }),
                    ]),
                    h('span', { style: `color:${empty ? '#f87171' : '#34d399'}; font-weight:bold; margin-left:10px;`, text: item.restId }),
                ]);
                if (!empty) row.onclick = () => handleBoltLink(item.restId);
                frag.appendChild(row);
            }
            viewerList.replaceChildren(frag);
        };

        const openViewer = () => {
            if (!viewer) {
                const closeX = h('span', { style: 'cursor:pointer; font-size:24px;', text: '✕' });
                closeX.setAttribute('data-nodrag', '1');
                closeX.onclick = () => { viewer.style.display = 'none'; };
                const header = h('div', { style: 'padding:15px; border-bottom:1px solid #333; display:flex; justify-content:space-between; align-items:center; cursor:move; background:#252525;' }, [
                    h('span', { style: 'font-weight:bold;', text: 'Вся база ID' }), closeX,
                ]);
                viewerSearch = h('input', { type: 'text', placeholder: 'Пошук у базі...', style: inputStyle });
                viewerSearch.oninput = (e) => renderViewerList(e.target.value);
                viewerList = h('div', { className: 'bolt-scroll', style: 'flex:1; overflow-y:auto; padding:0 12px 20px 20px; margin-right:6px;' });
                viewer = h('div', {
                    style: 'position:fixed; top:50%; left:50%; width:600px; height:750px; max-height:90vh; background:#1e1e1e; color:white; z-index:999999; border-radius:15px; display:none; flex-direction:column; border:1px solid #333; font-family:sans-serif; overflow:hidden; box-sizing:border-box;',
                }, [header, h('div', { style: 'padding:15px;' }, [viewerSearch]), viewerList]);
                document.body.appendChild(viewer);
                makeDraggable(viewer, header);
            }
            applyAntiZoom(viewer, true);
            viewer.style.display = 'flex';
            renderViewerList(viewerSearch.value);
        };

        // --- головна панель (Alt+B) ---
        statusEl = h('div', { style: 'font-size:11px; color:#34d399; cursor:pointer; text-decoration:underline;', text: 'Завантаження...' });
        statusEl.onclick = openViewer;
        const closeBtn = h('div', { style: 'cursor:pointer; color:#888; font-size:16px;', text: '✕' });
        const searchInput = h('input', { type: 'text', placeholder: 'Назва або ID...', style: inputStyle });
        const sugg = h('div', { style: 'position:absolute; top:105%; left:0; width:100%; background:#252525; border:1px solid #444; border-radius:8px; display:none; overflow:hidden; z-index:9999999; box-shadow:0 10px 20px rgba(0,0,0,0.5);' });
        const editLink = h('div', { style: 'color:#60a5fa; cursor:pointer;', text: 'Edit Sheet' });
        const syncLink = h('div', { style: 'color:#888; cursor:pointer;', text: 'Sync Now' });

        const main = h('div', {
            style: 'position:fixed; top:20px; right:20px; z-index:999998; background:#1e1e1e; color:white; padding:15px; border-radius:12px; box-shadow:0 10px 30px rgba(0,0,0,0.8); font-family:sans-serif; width:260px; display:none; border:1px solid #333; box-sizing:border-box;',
        }, [
            h('div', { style: 'display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;' }, [statusEl, closeBtn]),
            h('div', { style: 'position:relative;' }, [searchInput, sugg]),
            h('div', { style: 'display:flex; justify-content:space-between; margin-top:12px; font-size:10px;' }, [editLink, syncLink]),
        ]);
        document.body.appendChild(main);

        const hideMain = () => {
            main.style.display = 'none';
            sugg.style.display = 'none';
            searchInput.value = '';
            currentMatches = [];
        };

        const selectItem = (item) => { handleBoltLink(item.restId); hideMain(); };

        searchInput.oninput = (e) => {
            const term = e.target.value.trim().toLowerCase();
            sugg.replaceChildren();
            if (term.length < 2) { sugg.style.display = 'none'; currentMatches = []; return; }
            currentMatches = fullData
                .filter((i) => i.name.toLowerCase().includes(term) || i.integrId.toLowerCase().includes(term))
                .slice(0, 5);
            if (!currentMatches.length) { sugg.style.display = 'none'; return; }
            for (const item of currentMatches) {
                const empty = item.restId === '---';
                const div = h('div', { style: `padding:10px; border-bottom:1px solid #333; cursor:${empty ? 'default' : 'pointer'}; font-size:11px;` }, [
                    h('div', { style: `font-weight:bold; color:${empty ? '#666' : '#34d399'};`, text: item.name }),
                    h('div', { style: 'font-size:9px; color:#666;', text: item.integrId }),
                ]);
                if (!empty) {
                    div.onmousedown = (ev) => { ev.preventDefault(); selectItem(item); };
                    div.onmouseover = () => { div.style.background = '#333'; };
                    div.onmouseout = () => { div.style.background = 'transparent'; };
                }
                sugg.appendChild(div);
            }
            sugg.style.display = 'block';
        };

        searchInput.onkeydown = (e) => {
            if (e.key === 'Enter') {
                const firstValid = currentMatches.find((m) => m.restId !== '---');
                if (firstValid) selectItem(firstValid);
            }
        };

        closeBtn.onclick = hideMain;
        syncLink.onclick = fetchCloudData;
        editLink.onclick = () => GM_openInTab(EDIT_URL, { active: true });

        window.addEventListener('keydown', (e) => {
            if (e.altKey && e.code === 'KeyB') {
                e.preventDefault();
                if (main.style.display === 'none') {
                    main.style.display = 'block';
                    applyAntiZoom(main, false);
                    searchInput.focus();
                } else hideMain();
            } else if (e.key === 'Escape') {
                if (main.style.display !== 'none') hideMain();
                if (viewer && viewer.style.display !== 'none') viewer.style.display = 'none';
            }
        });
    }

    // ---------- старт ----------

    loadCache();
    if (IS_TOP && document.body) {
        buildUI();
        setStatus();
        if (!fullData.length || Date.now() - loadedStamp > CACHE_TTL) fetchCloudData();
    }
    scan();
    setInterval(scan, SCAN_MS);
})();
