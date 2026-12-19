/**
 * Reads ints, arrays/lists/slices/Vecs and strings from a paused frame through the Debug Adapter Protocol.
 * Works with debugpy, Delve, CodeLLDB and the Java debugger by looking at the values and types they show,
 * not at any one debugger's object model. Ported from the JetBrains plugin's XValueFrameReader.
 */

export interface Dap {
    request(command: string, args?: unknown): Promise<any>;
}

export interface ArrayData {
    name: string;
    values: string[];
    length: number;
    isString: boolean;
}

export interface Snapshot {
    ints: Record<string, number>;
    arrays: Record<string, ArrayData>;
    /** Short text of the other locals (booleans, dicts, floats...), for the variables strip. */
    others: Record<string, string>;
}

interface DapVariable {
    name: string;
    value: string;
    type?: string;
    variablesReference: number;
    indexedVariables?: number;
    namedVariables?: number;
}

export const MAX_CELLS = 40;
const MAX_VARIABLES = 60;
const REQUEST_TIMEOUT_MS = 3000;

const INT = /^[-+]?\d+$/;
/** LLDB sometimes prints "(int) 5" or "5 [0x5]"; Rust may add a type suffix like "5i32". */
const INT_LOOSE = /^(?:\([^)]*\)\s*)?([-+]?\d+)(?:[iu](?:8|16|32|64|128|size))?(?:\s*\[0x[0-9a-fA-F]+])?$/;
const NOT_INT_TYPE = /bool|float|double|f32|f64|decimal|complex|str|char|rune|\bbyte\b/i;
const INDEX_NAME = /^\[?(\d+)]?$/;
const SEQUENCE_TYPE = /list|tuple|array|slice|vec|deque|\[]|\[\d+]|\[[^\]]*;\s*\d+\s*]|ndarray|bytearray|bytes|span|IntArray|CharArray|\w\[\]/i;
const NOT_SEQUENCE_TYPE = /dict|map|set|hash|tree|iterator|generator|\brange\b|option|func|chan/i;
const LENGTH = /(?:len|size|length|count)\s*[:=]\s*(\d+)/i;
const PY_LENGTH = /\{\s*\w+\s*:\s*(\d+)\s*}/; // "{list: 5}"
const PAREN_LENGTH = /^\((\d+)\)/; // CodeLLDB "(5) vec![...]"
const TYPE_WITH_LENGTH = /^\s*\w+\s*:\s*(\d+)\s*$/;
const ARRAY_TYPE_LENGTH = /\[(\d+)]/; // Go "[5]int", Java "int[5]"
const RUST_ARRAY_TYPE_LENGTH = /;\s*(\d+)\s*]/; // Rust "[i32; 5]"
const STRING_TYPE = /^(str|string|String|&str|&'static str|&mut str|alloc::string::String|java\.lang\.String|&alloc::string::String)$/;
const SELF_NAMES = new Set(['self', 'this', '&self', '&mut self', '*self']);
const SKIP_SCOPE = /global|register|static|special|module|class variables|function variables/i;

function withTimeout<T>(p: Promise<T>, ms = REQUEST_TIMEOUT_MS): Promise<T | undefined> {
    return new Promise(resolve => {
        const t = setTimeout(() => resolve(undefined), ms);
        p.then(v => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(undefined); });
    });
}

async function variables(dap: Dap, ref: number, extra?: object): Promise<DapVariable[]> {
    if (!ref) return [];
    const body = await withTimeout(dap.request('variables', { variablesReference: ref, ...extra }));
    return (body?.variables ?? []) as DapVariable[];
}

export function emptySnapshot(): Snapshot {
    return { ints: {}, arrays: {}, others: {} };
}

export async function readFrame(dap: Dap, frameId: number): Promise<Snapshot> {
    const snap = emptySnapshot();
    const scopesBody = await withTimeout(dap.request('scopes', { frameId }));
    const scopes: any[] = scopesBody?.scopes ?? [];
    const locals: DapVariable[] = [];
    for (const scope of scopes) {
        if (scope.expensive || SKIP_SCOPE.test(scope.name ?? '')) continue;
        locals.push(...await variables(dap, scope.variablesReference));
        if (locals.length >= MAX_VARIABLES) break;
    }
    const selves: DapVariable[] = [];
    for (const v of locals.slice(0, MAX_VARIABLES)) {
        if (SELF_NAMES.has(v.name) && v.variablesReference) {
            selves.push(v);
            continue;
        }
        await accept(dap, snap, v, true);
    }
    for (const self of selves) {
        for (const field of (await variables(dap, self.variablesReference)).slice(0, MAX_VARIABLES)) {
            await accept(dap, snap, field, false);
        }
    }
    return snap;
}

async function accept(dap: Dap, snap: Snapshot, v: DapVariable, local: boolean) {
    const name = v.name;
    if (!name || !/^[A-Za-z_$]/.test(name)) return; // groups, "special variables", "(return)"...
    if (!local && (name in snap.ints || name in snap.arrays || name in snap.others)) return; // locals shadow fields
    const asInt = parseInt_(v.value, v.type);
    if (asInt !== undefined) {
        snap.ints[name] = asInt;
        return;
    }
    const str = asString(v.value, v.type);
    if (str !== undefined) {
        const chars = Array.from(str);
        snap.arrays[name] = { name, values: chars.slice(0, MAX_CELLS), length: chars.length, isString: true };
        return;
    }
    if (looksLikeSequence(v.value, v.type)) {
        let data = v.variablesReference ? await readSequence(dap, v) : undefined;
        if (!data) data = parseListLiteral(name, v.value);
        if (data) {
            snap.arrays[name] = data;
            return;
        }
    }
    if (!name.startsWith('__')) snap.others[name] = shorten(v.value);
}

function shorten(s: string | undefined): string {
    const t = (s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > 40 ? t.slice(0, 39) + '…' : t;
}

// ------------------------------------------------------------------ classification

export function parseInt_(value: string | undefined, type: string | undefined): number | undefined {
    if (value === undefined) return undefined;
    if (type && NOT_INT_TYPE.test(type)) return undefined;
    let v = value.trim();
    if (!INT.test(v)) {
        const m = INT_LOOSE.exec(v);
        if (!m) return undefined;
        v = m[1];
    }
    const n = Number(v);
    return Number.isSafeInteger(n) && Math.abs(n) <= 2 ** 31 ? n : undefined;
}

export function asString(value: string | undefined, type: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    const v = value.trim();
    const t = (type ?? '').trim();
    const stringType = !t || /str|string/i.test(t);
    if (!stringType || /\[|vec|list|slice/i.test(t)) return undefined;
    if (v.length < 2) return t && STRING_TYPE.test(t) ? v : undefined;
    // Java shows strings as "abc" too; Go may prefix with the type when it is a named string type.
    const q = v[0];
    if ((q === "'" || q === '"') && v[v.length - 1] === q) return unescape(v.slice(1, -1));
    if (t && STRING_TYPE.test(t)) return v; // shown without quotes
    return undefined;
}

export function looksLikeSequence(value: string | undefined, type: string | undefined): boolean {
    const t = type ?? '';
    const v = (value ?? '').trim();
    if (t && NOT_SEQUENCE_TYPE.test(t) && !/vec|slice|\[]/i.test(t)) return false;
    if (t && SEQUENCE_TYPE.test(t)) return true;
    if (v.startsWith('{') && v.includes(':') && !PY_LENGTH.test(v)) return false; // a dict
    return v.startsWith('[') || /^(vec!?|\[]|size=|len[:=]|\(\d+\)\s*(vec!|\[))/i.test(v) || PY_LENGTH.test(v);
}

function lengthHint(value: string | undefined, type: string | undefined): number | undefined {
    for (const s of [value, type]) {
        if (!s) continue;
        const m = LENGTH.exec(s) ?? PY_LENGTH.exec(s) ?? PAREN_LENGTH.exec(s.trim());
        if (m) return Number(m[1]);
    }
    if (type) {
        const m = TYPE_WITH_LENGTH.exec(type) ?? RUST_ARRAY_TYPE_LENGTH.exec(type) ?? ARRAY_TYPE_LENGTH.exec(type);
        if (m) return Number(m[1]);
    }
    if (value) {
        const m = /^\w*\[(\d+)]/.exec(value.trim()); // Java "int[5]@123"
        if (m) return Number(m[1]);
    }
    return undefined;
}

async function readSequence(dap: Dap, v: DapVariable): Promise<ArrayData | undefined> {
    let length = lengthHint(v.value, v.type) ?? (v.indexedVariables || undefined);
    const children = v.indexedVariables
        ? await variables(dap, v.variablesReference, { filter: 'indexed', start: 0, count: Math.min(v.indexedVariables, MAX_CELLS) })
        : await variables(dap, v.variablesReference);
    const indexed = new Map<number, DapVariable>();
    for (const c of children) {
        const m = INDEX_NAME.exec(c.name.trim());
        if (m) indexed.set(Number(m[1]), c);
        else if (length === undefined && /^(__len__|len\(\)|len|length|size)$/.test(c.name)) {
            const n = parseInt_(c.value, c.type);
            if (n !== undefined) length = n;
        }
    }
    if (!indexed.size) return length === 0 ? { name: v.name, values: [], length: 0, isString: false } : undefined;
    const cells: string[] = [];
    for (let i = 0; indexed.has(i) && cells.length < MAX_CELLS; i++) cells.push(cellText(indexed.get(i)!));
    const len = length !== undefined ? Math.max(length, cells.length) : Math.max(indexed.size, cells.length);
    return { name: v.name, values: cells, length: len, isString: false };
}

/** "[1, 2, 3]" (possibly after a prefix like "{list: 3} " or "(3) vec!") when the debugger gives no children. */
export function parseListLiteral(name: string, value: string | undefined): ArrayData | undefined {
    if (value === undefined) return undefined;
    const v = value.trim();
    const open = v.indexOf('[');
    if (open < 0 || !v.endsWith(']')) return undefined;
    const body = v.slice(open + 1, -1).trim();
    if (body.endsWith('...') || body.endsWith('…')) return undefined; // truncated
    const cells: string[] = [];
    if (body) {
        let depth = 0, start = 0;
        let quote = '';
        for (let i = 0; i <= body.length; i++) {
            const c = i < body.length ? body[i] : ',';
            if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
            if (c === "'" || c === '"') quote = c;
            else if ('[({'.includes(c)) depth++;
            else if ('])}'.includes(c)) depth--;
            else if (c === ',' && depth === 0) {
                cells.push(stripCharQuotes(body.slice(start, i).trim()));
                start = i + 1;
            }
        }
    }
    return { name, values: cells.slice(0, MAX_CELLS), length: cells.length, isString: false };
}

function cellText(c: DapVariable): string {
    let v = (c.value ?? '?').trim();
    const i = parseInt_(v, c.type);
    if (i !== undefined) return String(i);
    if (v === 'True' || v === 'true') return 'T';
    if (v === 'False' || v === 'false') return 'F';
    if (v === 'None' || v === 'nil' || v === 'null') return '·';
    const m = PY_LENGTH.exec(v); // nested list: "{list: 3} [1, 2, 3]" -> "[1, 2, 3]"
    if (m && m.index === 0) v = v.slice(m[0].length).trim();
    v = v.replace(/^\(\d+\)\s*vec!/, '').replace(/^\[\]\w+ len: \d+, cap: \d+, /, '');
    return stripCharQuotes(v);
}

function stripCharQuotes(v: string): string {
    if (v.length >= 3 && (v[0] === "'" || v[0] === '"') && v[v.length - 1] === v[0]) {
        const inner = unescape(v.slice(1, -1));
        if (Array.from(inner).length === 1) return inner;
        return '"' + inner + '"';
    }
    // Go runes print as "97 = 'a'"; LLDB chars as "97 'a'".
    const rune = /^\d+\s*(?:=\s*)?'(.+)'$/.exec(v);
    if (rune) return unescape(rune[1]);
    return v;
}

function unescape(s: string): string {
    if (!s.includes('\\')) return s;
    let out = '';
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '\\' && i + 1 < s.length) {
            const n = s[++i];
            out += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n === '0' ? '\0' : n;
        } else out += c;
    }
    return out;
}
