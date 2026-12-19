/**
 * Language-neutral source analysis, working on plain text: where functions are, which variables index
 * which arrays, and under which line each variable's arrows go. Ported from the JetBrains plugin's
 * CodeAnalysis.fromText. All line numbers here are 0-based.
 */

export type Lang = 'python' | 'go' | 'rust' | 'java';

export function langOf(fileName: string, languageId?: string): Lang | undefined {
    const id = (languageId ?? '').toLowerCase();
    if (id === 'python' || /\.pyw?$/i.test(fileName)) return 'python';
    if (id === 'go' || /\.go$/i.test(fileName)) return 'go';
    if (id === 'rust' || /\.rs$/i.test(fileName)) return 'rust';
    if (id === 'java' || /\.java$/i.test(fileName)) return 'java';
    return undefined;
}

export interface FunctionInfo {
    name: string;
    /** Line of `def` / `func` / `fn` / the method signature. */
    headerLine: number;
    /** First line of the body (after the signature, which can span lines). */
    bodyLine: number;
    /** Last line of the function. */
    endLine: number;
    /** Enclosing class (Python/Java) or Rust `mod`, when there is one. */
    container?: string;
    /** Names of enclosing Rust `mod` blocks, outermost first. */
    modules?: string[];
}

export interface CodeAnalysis {
    /** arrayName -> variables used inside its subscripts, e.g. arr[right - 1] gives arr -> {right}. */
    indexVars: Map<string, Set<string>>;
    /** variable name -> line the arrows for it go under. */
    anchorLine: Map<string, number>;
    /** every unqualified name referenced in the function. */
    referenced: Set<string>;
    fallbackLine: number;
}

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/g;
/** name[ ...  or  name.as_bytes()[ ...  (the subscript itself is matched by hand, it can nest). */
const SUBSCRIPT = /([A-Za-z_][A-Za-z0-9_]*)((?:\s*\.\s*(?:as_bytes|as_slice|chars|bytes|toCharArray)\s*\(\s*\))*)\s*\[/g;
/** name.charAt( ... ), name.get( ... ), name.chars().nth( ... ), name.at( ... ) */
const INDEX_CALL = /([A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*(?:chars|bytes)\s*\(\s*\))?\s*\.\s*(?:charAt|get|nth|at|codePointAt)\s*\(/g;

export const KEYWORDS = new Set([
    'if', 'else', 'for', 'while', 'in', 'not', 'and', 'or', 'return', 'def', 'func', 'fn', 'let', 'mut', 'var',
    'val', 'const', 'range', 'len', 'int', 'str', 'list', 'true', 'false', 'True', 'False', 'None', 'nil', 'null',
    'self', 'this', 'new', 'class', 'struct', 'impl', 'match', 'case', 'break', 'continue', 'pass', 'elif',
    'usize', 'isize', 'i32', 'i64', 'u8', 'u32', 'u64', 'as', 'loop', 'go', 'defer', 'package', 'import', 'from',
    'fun', 'when', 'is', 'until', 'downTo', 'step', 'type', 'pub', 'ref', 'move', 'where', 'lambda', 'yield',
    'public', 'private', 'protected', 'static', 'final', 'void', 'boolean', 'char', 'long', 'double', 'float',
    'String', 'List', 'Vec', 'Option', 'Some', 'Ok', 'Err', 'mod', 'use', 'crate', 'super', 'Self',
]);

// ------------------------------------------------------------------ blanking comments and strings

/**
 * Replaces the contents of comments and string literals with spaces, keeping every offset and newline, so
 * braces and words inside them are not taken for code.
 */
export function blank(text: string, lang: Lang): string {
    const out = text.split('');
    const n = text.length;
    const fill = (from: number, to: number) => {
        for (let k = from; k < to && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
    };
    let i = 0;
    while (i < n) {
        const c = text[i];
        const next = text[i + 1];
        if (lang === 'python') {
            if (c === '#') {
                let j = i;
                while (j < n && text[j] !== '\n') j++;
                fill(i, j);
                i = j;
                continue;
            }
            if (c === '"' || c === "'") {
                const triple = text.startsWith(c.repeat(3), i);
                const q = triple ? c.repeat(3) : c;
                let j = i + q.length;
                while (j < n && !text.startsWith(q, j) && (triple || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
                fill(i + q.length, j);
                i = Math.min(n, j + q.length);
                continue;
            }
        } else {
            if (c === '/' && next === '/') {
                let j = i;
                while (j < n && text[j] !== '\n') j++;
                fill(i, j);
                i = j;
                continue;
            }
            if (c === '/' && next === '*') {
                const end = text.indexOf('*/', i + 2);
                const j = end < 0 ? n : end + 2;
                fill(i, j);
                i = j;
                continue;
            }
            if (c === '"' || (c === '`' && lang === 'go')) {
                let j = i + 1;
                while (j < n && text[j] !== c) j += text[j] === '\\' && c === '"' ? 2 : 1;
                fill(i + 1, j);
                i = j + 1;
                continue;
            }
            if (c === "'") {
                // A char/rune literal ('a', '\n', '\u{1F600}'), not a Rust lifetime ('a).
                const m = /^'(\\[^']{1,10}|[^\\'\n])'/.exec(text.slice(i, i + 14));
                if (m) {
                    fill(i + 1, i + m[0].length - 1);
                    i += m[0].length;
                    continue;
                }
            }
        }
        i++;
    }
    return out.join('');
}

// ------------------------------------------------------------------ finding functions

const PY_DEF = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;
const PY_CLASS = /^(\s*)class\s+([A-Za-z_]\w*)/;
const GO_FUNC = /^\s*func\s*(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*[[(]/;
const RS_FN = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:const|async|unsafe|extern\s*(?:"[^"]*")?)\s+)*fn\s+([A-Za-z_]\w*)/;
const RS_MOD = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*\{/;
const JAVA_METHOD = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|private|protected|static|final|synchronized|abstract|native|default|strictfp)\s+)*(?:<[^>]*>\s+)?[\w.$<>\[\],?\s]+?\s+([A-Za-z_$][\w$]*)\s*\(/;
const JAVA_CLASS = /\b(?:class|record|enum|interface)\s+([A-Za-z_$][\w$]*)/;
const NOT_A_METHOD = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'else', 'try', 'synchronized', 'throw', 'do']);

export function listFunctions(text: string, lang: Lang): FunctionInfo[] {
    const lines = blank(text, lang).split('\n');
    return lang === 'python' ? pythonFunctions(lines) : braceFunctions(lines, lang);
}

/** The innermost function containing `line`, or undefined at top level. */
export function functionAt(text: string, lang: Lang, line: number): FunctionInfo | undefined {
    return innermost(listFunctions(text, lang), line);
}

export function innermost(fns: FunctionInfo[], line: number): FunctionInfo | undefined {
    let best: FunctionInfo | undefined;
    for (const f of fns) {
        if (line < f.headerLine || line > f.endLine) continue;
        if (!best || f.headerLine >= best.headerLine) best = f;
    }
    return best;
}

const indentOf = (s: string) => s.length - s.trimStart().length;

function pythonFunctions(lines: string[]): FunctionInfo[] {
    const result: FunctionInfo[] = [];
    const classes: { indent: number; name: string }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        const indent = indentOf(line);
        while (classes.length && classes[classes.length - 1].indent >= indent) classes.pop();
        const cls = PY_CLASS.exec(line);
        if (cls) {
            classes.push({ indent, name: cls[2] });
            continue;
        }
        const m = PY_DEF.exec(line);
        if (!m) continue;
        // The signature can span lines: it ends at the ':' once parentheses balance.
        let depth = 0;
        let sigEnd = i;
        for (let j = i; j < lines.length; j++) {
            for (const ch of lines[j]) {
                if (ch === '(' || ch === '[' || ch === '{') depth++;
                else if (ch === ')' || ch === ']' || ch === '}') depth--;
            }
            sigEnd = j;
            if (depth <= 0 && /:\s*$/.test(lines[j])) break;
        }
        let end = sigEnd;
        for (let j = sigEnd + 1; j < lines.length; j++) {
            if (!lines[j].trim()) continue;
            if (indentOf(lines[j]) <= indent) break;
            end = j;
        }
        const container = classes.length ? classes[classes.length - 1].name : undefined;
        result.push({ name: m[2], headerLine: i, bodyLine: Math.min(sigEnd + 1, end), endLine: end, container });
    }
    return result;
}

function braceFunctions(lines: string[], lang: Lang): FunctionInfo[] {
    const text = lines.join('\n');
    const lineStarts: number[] = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1);
    const lineOf = (offset: number) => {
        let lo = 0, hi = lineStarts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1;
        }
        return lo;
    };
    const matchBrace = (open: number) => {
        let depth = 0;
        for (let k = open; k < text.length; k++) {
            if (text[k] === '{') depth++;
            else if (text[k] === '}' && --depth === 0) return k;
        }
        return text.length - 1;
    };

    // Containers (Rust mod, Java class) with their brace ranges, to name functions' enclosing modules.
    const containers: { name: string; from: number; to: number; kind: 'mod' | 'class' }[] = [];
    for (let i = 0; i < lines.length; i++) {
        const mod = lang === 'rust' ? RS_MOD.exec(lines[i]) : null;
        const cls = lang === 'java' ? JAVA_CLASS.exec(lines[i]) : null;
        if (!mod && !cls) continue;
        const open = text.indexOf('{', lineStarts[i]);
        if (open < 0) continue;
        containers.push({ name: (mod ?? cls)![1], from: lineOf(open), to: lineOf(matchBrace(open)), kind: mod ? 'mod' : 'class' });
    }

    const result: FunctionInfo[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let name: string | undefined;
        if (lang === 'go') name = GO_FUNC.exec(line)?.[1];
        else if (lang === 'rust') name = RS_FN.exec(line)?.[1];
        else {
            const m = JAVA_METHOD.exec(line);
            if (m && !NOT_A_METHOD.has(m[1]) && !/^\s*(return|new|throw|else)\b/.test(line) && !/=/.test(line.slice(0, line.indexOf('(')))) name = m[1];
        }
        if (!name) continue;
        // Find the body's '{' after the signature, unless a ';' ends it first (a declaration without body).
        let k = lineStarts[i] + line.search(/\S/);
        let parens = 0;
        let open = -1;
        for (; k < text.length; k++) {
            const ch = text[k];
            if (ch === '(') parens++;
            else if (ch === ')') parens--;
            else if (ch === ';' && parens === 0) break;
            else if (ch === '{' && parens === 0) { open = k; break; }
        }
        if (open < 0) continue;
        const close = matchBrace(open);
        const openLine = lineOf(open);
        const endLine = lineOf(close);
        const around = containers.filter(c => c.from <= i && i <= c.to);
        const modules = around.filter(c => c.kind === 'mod').map(c => c.name);
        const cls = around.filter(c => c.kind === 'class').pop();
        result.push({
            name,
            headerLine: i,
            bodyLine: Math.min(openLine + 1, endLine),
            endLine,
            container: cls?.name ?? modules[modules.length - 1],
            modules: lang === 'rust' ? modules : undefined,
        });
    }
    return result;
}

// ------------------------------------------------------------------ what the function's code says

/**
 * Analyses lines [fromLine, toLine] of `text` (the function around the current line, or the whole file).
 */
export function analyze(text: string, lang: Lang, fromLine: number, toLine: number): CodeAnalysis {
    const all = blank(text, lang).split('\n');
    const result: CodeAnalysis = {
        indexVars: new Map(),
        anchorLine: new Map(),
        referenced: new Set(),
        fallbackLine: fromLine,
    };
    const lines = all.slice(fromLine, toLine + 1);
    const body = lines.join('\n');
    const starts: number[] = [];
    let off = 0;
    for (const l of lines) { starts.push(off); off += l.length + 1; }
    const lineAt = (offset: number) => {
        let ln = 0;
        while (ln + 1 < starts.length && starts[ln + 1] <= offset) ln++;
        return fromLine + ln;
    };

    for (const m of body.matchAll(IDENT)) {
        const name = m[0];
        const at = m.index!;
        // Keywords, and type suffixes of number literals like 10usize, are not variables.
        if (KEYWORDS.has(name) || (at > 0 && /[0-9]/.test(body[at - 1]))) continue;
        result.referenced.add(name);
        if (!result.anchorLine.has(name)) result.anchorLine.set(name, lineAt(at));
    }
    collectIndexes(body, SUBSCRIPT, '[', ']', result);
    collectIndexes(body, INDEX_CALL, '(', ')', result);
    return result;
}

function collectIndexes(text: string, re: RegExp, open: string, close: string, result: CodeAnalysis) {
    for (const m of text.matchAll(re)) {
        const array = m[1];
        if (KEYWORDS.has(array)) continue;
        let depth = 1;
        let i = m.index! + m[0].length;
        const start = i;
        while (i < text.length && depth > 0) {
            if (text[i] === open) depth++;
            else if (text[i] === close) depth--;
            i++;
        }
        const index = text.slice(start, Math.max(start, i - 1));
        let into = result.indexVars.get(array);
        if (!into) result.indexVars.set(array, (into = new Set()));
        for (const n of index.matchAll(IDENT)) {
            const name = n[0];
            if (!KEYWORDS.has(name) && name !== array) into.add(name);
        }
    }
}
