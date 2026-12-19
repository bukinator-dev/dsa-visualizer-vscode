// @ts-check
/* The replay panel: the current function's code, with array cells and pointer arrows drawn under the lines
   that use them, a step slider and the variables of the step. Everything from the extension is inserted as
   text (textContent / SVG text nodes), never as HTML. */
(function () {
    const vscode = acquireVsCodeApi();
    const $ = id => /** @type {HTMLElement} */ (document.getElementById(id));
    const codeEl = $('code'), varsEl = $('vars'), statusEl = $('status'), noteEl = $('note'), emptyEl = $('empty');
    const slider = /** @type {HTMLInputElement} */ ($('slider'));
    const speedEl = /** @type {HTMLSelectElement} */ ($('speed'));
    const playBtn = $('play');
    const SVG = 'http://www.w3.org/2000/svg';

    const LIGHT = ['#1F6FEB', '#1A7F37', '#CF222E', '#8250DF', '#BC4C00', '#0E7C86'];
    const DARK = ['#58A6FF', '#3FB950', '#FF7B72', '#D2A8FF', '#FFA657', '#39C5CF'];
    const KEYWORDS = new Set(('def class return if elif else for while in not and or is None True False pass break continue ' +
        'lambda yield import from as with try except finally raise global nonlocal assert del async await ' +
        'func package var const type struct interface map chan go defer select switch case default range nil true false ' +
        'fn let mut pub impl trait enum match loop use mod crate self Self super where ref move unsafe dyn ' +
        'public private protected static final void int long double float boolean char new this extends implements throws throw catch do byte short')
        .split(' '));

    /** @type {any} */ let data = null;
    let index = 0;
    let timer = 0;
    let speed = 400;
    /** Cache of rendered code per function, so stepping inside a function only redraws what changes. */
    let renderedKey = '';

    const isDark = () => document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast');
    const color = i => (isDark() ? DARK : LIGHT)[i % LIGHT.length];

    // ---------------------------------------------------------------- text measuring

    const canvas = document.createElement('canvas');
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    function font(bold) {
        const cs = getComputedStyle(document.body);
        const family = cs.getPropertyValue('--vscode-editor-font-family') || 'monospace';
        const size = cs.getPropertyValue('--vscode-editor-font-size') || '13px';
        return `${bold ? 'bold ' : ''}${size.trim()} ${family}`;
    }
    function textW(s, bold) {
        ctx.font = font(bold);
        return ctx.measureText(s).width;
    }
    function lineH() {
        const v = parseFloat(getComputedStyle(codeEl).lineHeight);
        return isNaN(v) ? 19 : v;
    }

    // ---------------------------------------------------------------- code

    function tokenize(line, target) {
        const re = /(#.*$|\/\/.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'|'(?:\\.|[^'\\])*'(?=\W|$)|`[^`]*`)|(\b\d[\w.]*)|([A-Za-z_$][\w$]*)|(\s+)|(.)/g;
        let m;
        while ((m = re.exec(line))) {
            const span = document.createElement('span');
            span.textContent = m[0];
            if (m[1]) span.className = 'tok-comment';
            else if (m[2]) span.className = 'tok-string';
            else if (m[3]) span.className = 'tok-number';
            else if (m[4] && KEYWORDS.has(m[4])) span.className = 'tok-keyword';
            else if (m[4] && line.slice(re.lastIndex).trimStart().startsWith('(')) span.className = 'tok-call';
            target.appendChild(span);
        }
    }

    function renderCode(step) {
        const key = `${step.file}|${step.fnStart}|${step.fnEnd}`;
        if (key === renderedKey) return;
        renderedKey = key;
        codeEl.textContent = '';
        const lines = data.sources[step.file] || [];
        for (let ln = step.fnStart; ln <= step.fnEnd && ln < lines.length; ln++) {
            const row = document.createElement('div');
            row.className = 'line';
            row.dataset.line = String(ln);
            const gutter = document.createElement('span');
            gutter.className = 'gutter';
            gutter.textContent = String(ln + 1);
            const text = document.createElement('span');
            text.className = 'text';
            tokenize(lines[ln].replace(/\t/g, '    ') || ' ', text);
            row.append(gutter, text);
            row.addEventListener('dblclick', () => vscode.postMessage({ type: 'openLine', file: step.file, line: ln }));
            row.title = 'Double-click to open this line in the editor';
            codeEl.appendChild(row);
            const blocks = document.createElement('div');
            blocks.className = 'blocks';
            blocks.dataset.after = String(ln);
            codeEl.appendChild(blocks);
        }
    }

    function render() {
        if (!data || !data.steps.length) {
            emptyEl.style.display = '';
            codeEl.textContent = '';
            varsEl.textContent = '';
            statusEl.textContent = '';
            renderedKey = '';
            return;
        }
        emptyEl.style.display = 'none';
        const step = data.steps[index];
        renderCode(step);

        for (const row of codeEl.querySelectorAll('.line')) {
            row.classList.toggle('current', Number(/** @type {HTMLElement} */ (row).dataset.line) === step.line);
        }
        const lines = data.sources[step.file] || [];
        const byLine = new Map();
        for (const a of step.arrays) {
            if (!byLine.has(a.anchor)) byLine.set(a.anchor, []);
            byLine.get(a.anchor).push(a);
        }
        for (const blocks of codeEl.querySelectorAll('.blocks')) {
            const el = /** @type {HTMLElement} */ (blocks);
            const ln = Number(el.dataset.after);
            el.textContent = '';
            const arrays = byLine.get(ln);
            if (!arrays) continue;
            const indent = ((lines[ln] || '').replace(/\t/g, '    ').match(/^\s*/) || [''])[0].length + 4;
            for (const a of arrays) el.appendChild(drawArray(a, indent));
        }
        const current = codeEl.querySelector('.line.current');
        if (current) current.scrollIntoView({ block: 'nearest' });

        renderVars(step);
        slider.max = String(data.steps.length - 1);
        slider.value = String(index);
        slider.style.display = data.live ? 'none' : '';
        const where = `${step.fnName} · line ${step.line + 1}`;
        statusEl.textContent = data.live ? `paused · ${where}` : `step ${index + 1} / ${data.steps.length} · ${where}`;
        noteEl.textContent = data.note || '';
        noteEl.style.display = data.note ? '' : 'none';
        for (const id of ['first', 'prev', 'play', 'next', 'last', 'speed']) $(id).style.display = data.live ? 'none' : '';
    }

    function renderVars(step) {
        varsEl.textContent = '';
        const add = (name, value, cls, dot, title) => {
            const chip = document.createElement('span');
            chip.className = 'chip ' + (cls || '');
            if (dot !== undefined) {
                const d = document.createElement('span');
                d.className = 'dot';
                d.style.background = color(dot);
                chip.appendChild(d);
            }
            const n = document.createElement('span');
            n.className = 'name';
            n.textContent = name + ' = ';
            const v = document.createElement('span');
            v.textContent = value;
            chip.append(n, v);
            if (title) chip.title = title;
            varsEl.appendChild(chip);
        };
        for (const i of step.ints) {
            const changed = i.prev !== undefined && i.prev !== null && i.prev !== i.value;
            add(i.name, String(i.value) + (changed ? `  (was ${i.prev})` : ''), changed ? 'changed' : '', i.color);
        }
        for (const [name, value] of step.others) add(name, value, 'other');
    }

    // ---------------------------------------------------------------- the array drawing (port of ArrowsRenderer)

    function el(tag, attrs, text) {
        const e = document.createElementNS(SVG, tag);
        for (const k in attrs) e.setAttribute(k, String(attrs[k]));
        if (text !== undefined) e.textContent = text;
        return e;
    }

    function drawArray(view, indentCols) {
        const lh = lineH();
        const chW = textW('0');
        const cellH = lh + 4;
        let cellW = textW('00');
        for (const v of view.values) cellW = Math.max(cellW, textW(v));
        cellW = Math.max(cellW, textW(String(view.values.length))) + 12;
        const xStart = 48 + indentCols * chW; // 48px: the gutter
        const labelW = textW(view.name) + 12;
        const beforeSlot = view.pointers.some(p => p.index < 0);
        const cellsX = xStart + labelW + (beforeSlot ? cellW : 0);
        const shown = view.values.length;
        const afterSlot = view.pointers.some(p => p.index >= shown) || view.length > shown;
        const slots = shown + (afterSlot ? 1 : 0);

        // Place labels right-to-left so a label never sits on top of another pointer's arrow.
        const sorted = [...view.pointers].sort((a, b) => b.index - a.index || a.name.localeCompare(b.name));
        const rowsUsed = [];
        const placed = [];
        let maxRight = cellsX + slots * cellW;
        for (const p of sorted) {
            const cx = cellsX + Math.max(-1, Math.min(p.index, slots - 1)) * cellW + cellW / 2;
            const moved = p.prev !== undefined && p.prev !== null && p.prev !== p.index;
            const text = `${p.name} = ${p.index}` + (moved ? `  (was ${p.prev})` : '');
            const w = textW(text, true);
            const from = cx, to = cx + 10 + w + 8;
            let row = 0;
            for (; ; row++) {
                if (row === rowsUsed.length) rowsUsed.push([]);
                if (!rowsUsed[row].some(r => from < r[1] && r[0] < to)) break;
            }
            rowsUsed[row].push([from, to]);
            placed.push({ p, cx, row, text, moved });
            maxRight = Math.max(maxRight, to);
        }
        const rows = rowsUsed.length;
        const top = 4;
        const height = top + cellH + lh + 8 + (rows ? lh / 2 + rows * lh : 0) + 4;
        const width = maxRight + 8;

        const svg = el('svg', { width, height, class: 'array' });
        svg.appendChild(el('text', { x: xStart, y: top + cellH / 2, class: 'aname', 'dominant-baseline': 'central' }, view.name));

        const indexY = top + cellH + lh - 4;
        if (beforeSlot) {
            svg.appendChild(el('rect', { x: cellsX - cellW, y: top, width: cellW, height: cellH, class: 'slot' }));
            svg.appendChild(el('text', { x: cellsX - cellW / 2, y: indexY, class: 'idx' }, '-1'));
        }
        const changed = new Set(view.changed);
        for (let i = 0; i < shown; i++) {
            const x = cellsX + i * cellW;
            const ch = changed.has(i);
            svg.appendChild(el('rect', { x, y: top, width: cellW, height: cellH, class: ch ? 'cell changed' : 'cell' }));
            svg.appendChild(el('text', { x: x + cellW / 2, y: top + cellH / 2, class: ch ? 'val changed' : 'val', 'dominant-baseline': 'central' }, view.values[i]));
            svg.appendChild(el('text', { x: x + cellW / 2, y: indexY, class: 'idx' }, String(i)));
        }
        if (view.length > shown) {
            svg.appendChild(el('text', { x: cellsX + shown * cellW + cellW / 2, y: top + cellH / 2, class: 'idx', 'dominant-baseline': 'central' },
                `… ${view.length}`));
        } else if (slots > shown) {
            svg.appendChild(el('rect', { x: cellsX + shown * cellW, y: top, width: cellW, height: cellH, class: 'slot' }));
            svg.appendChild(el('text', { x: cellsX + shown * cellW + cellW / 2, y: indexY, class: 'idx' }, String(shown)));
        }

        // Window between the outermost pointers.
        if (view.pointers.length >= 2 && shown > 0) {
            let lo = Math.min(...view.pointers.map(p => p.index));
            let hi = Math.max(...view.pointers.map(p => p.index));
            lo = Math.max(lo, 0);
            hi = Math.min(hi, shown - 1);
            if (lo <= hi) svg.appendChild(el('rect', { x: cellsX + lo * cellW, y: top - 3, width: (hi - lo + 1) * cellW, height: cellH + 6, class: 'window' }));
        }
        const arrowTop = indexY + 8;
        const rowsTop = arrowTop + lh / 2;
        for (const pl of placed) {
            const c = color(pl.p.color);
            const mid = rowsTop + pl.row * lh + lh / 2;
            const g = el('g', { class: pl.moved ? 'ptr moved' : 'ptr' });
            g.appendChild(el('path', { d: `M${pl.cx} ${arrowTop + 2} V${mid} H${pl.cx + 7}`, stroke: c, fill: 'none', 'stroke-width': 1.6 }));
            g.appendChild(el('path', { d: `M${pl.cx} ${arrowTop - 3} L${pl.cx - 4} ${arrowTop + 4} L${pl.cx + 4} ${arrowTop + 4} Z`, fill: c }));
            g.appendChild(el('text', { x: pl.cx + 10, y: mid, fill: c, class: 'plabel', 'dominant-baseline': 'central' }, pl.text));
            svg.appendChild(g);
        }
        return svg;
    }

    // ---------------------------------------------------------------- controls

    function go(i, fromUser) {
        if (!data) return;
        const n = Math.max(0, Math.min(i, data.steps.length - 1));
        if (n === index && !fromUser) return;
        index = n;
        render();
        vscode.postMessage({ type: 'step', index });
    }
    function stop() {
        if (timer) clearInterval(timer);
        timer = 0;
        playBtn.textContent = '▶';
    }
    function play() {
        if (!data) return;
        if (timer) return stop();
        if (index >= data.steps.length - 1) go(0, true);
        playBtn.textContent = '⏸';
        timer = setInterval(() => {
            if (index >= data.steps.length - 1) return stop();
            go(index + 1, true);
        }, speed);
    }

    $('first').addEventListener('click', () => { stop(); go(0, true); });
    $('prev').addEventListener('click', () => { stop(); go(index - 1, true); });
    $('next').addEventListener('click', () => { stop(); go(index + 1, true); });
    $('last').addEventListener('click', () => { stop(); go(data ? data.steps.length - 1 : 0, true); });
    $('rerun').addEventListener('click', () => vscode.postMessage({ type: 'rerun' }));
    playBtn.addEventListener('click', play);
    slider.addEventListener('input', () => { stop(); go(Number(slider.value), true); });
    speedEl.addEventListener('change', () => {
        speed = Number(speedEl.value);
        if (timer) { stop(); play(); }
    });
    window.addEventListener('keydown', e => {
        if (e.target === speedEl) return;
        if (e.key === 'ArrowRight') { stop(); go(index + 1, true); e.preventDefault(); }
        else if (e.key === 'ArrowLeft') { stop(); go(index - 1, true); e.preventDefault(); }
        else if (e.key === ' ') { play(); e.preventDefault(); }
        else if (e.key === 'Home') { stop(); go(0, true); e.preventDefault(); }
        else if (e.key === 'End') { stop(); go(data ? data.steps.length - 1 : 0, true); e.preventDefault(); }
    });

    window.addEventListener('message', e => {
        const msg = e.data;
        if (msg.type === 'load') {
            stop();
            data = msg.data;
            index = Math.min(msg.index || 0, Math.max(0, data.steps.length - 1));
            speed = msg.speed || speed;
            const option = [...speedEl.options].find(o => Number(o.value) === speed);
            if (option) speedEl.value = option.value;
            renderedKey = '';
            render();
        } else if (msg.type === 'goto') {
            stop();
            go(msg.index, false);
        }
    });

    // Redraw when the theme changes (colours) or the font changes size.
    new MutationObserver(() => { renderedKey = ''; render(); }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    render();
    vscode.postMessage({ type: 'ready' });
})();
