/**
 * Turns recorded steps into what the replay panel draws: for each step, the arrays the current function
 * uses, the pointer ints into each, and the line each block goes under. Ported from ArrowsPresenter.
 */
import { analyze, CodeAnalysis, FunctionInfo, innermost, Lang, listFunctions } from './analysis';
import { Snapshot } from './reader';
import { Step } from './recorder';

/** Int names that look like pointers even when they are never used as a subscript. */
export const POINTER_NAME =
    /^(?:.*(pointer|ptr|idx|index|left|right|start|end|slow|fast|low|high|head|tail|cur|pos).*|[ijklrpq]|[ijkpq]\d|lo|hi|mid)$/i;

export interface PointerView {
    name: string;
    index: number;
    prev?: number;
    color: number;
}

export interface ArrayView {
    name: string;
    values: string[];
    length: number;
    isString: boolean;
    pointers: PointerView[];
    changed: number[];
    /** 0-based line the block is drawn under. */
    anchor: number;
}

export interface IntView {
    name: string;
    value: number;
    prev?: number;
    color?: number;
}

export interface StepView {
    file: string;
    line: number;
    fnName: string;
    fnStart: number;
    fnEnd: number;
    depth: number;
    arrays: ArrayView[];
    ints: IntView[];
    others: [string, string][];
}

export interface SourceFile {
    text: string;
    lang: Lang;
}

interface FileInfo {
    source: SourceFile;
    lines: number;
    functions: FunctionInfo[];
    analyses: Map<string, CodeAnalysis>;
}

export function buildViews(steps: Step[], sourceOf: (file: string) => SourceFile | undefined): StepView[] {
    const files = new Map<string, FileInfo | null>();
    const colors = new Map<string, number>();
    const colorFor = (name: string) => {
        let c = colors.get(name);
        if (c === undefined) colors.set(name, (c = colors.size));
        return c;
    };
    const previous = new Map<string, Snapshot>();
    let lastDepth = 0;

    return steps.map(step => {
        let info = files.get(step.file);
        if (info === undefined) {
            const source = sourceOf(step.file);
            info = source ? {
                source,
                lines: source.text.split('\n').length,
                functions: listFunctions(source.text, source.lang),
                analyses: new Map(),
            } : null;
            files.set(step.file, info);
        }

        // Forget calls that have returned, so a new call at the same depth does not compare with an old one.
        if (step.depth < lastDepth) {
            for (const key of [...previous.keys()]) if (Number(key.split(':')[0]) > step.depth) previous.delete(key);
        }
        lastDepth = step.depth;
        const callKey = `${step.depth}:${step.frameName}:${step.file}`;
        const prev = previous.get(callKey);
        previous.set(callKey, step.snapshot);

        const fn = info ? innermost(info.functions, step.line) : undefined;
        const fnStart = fn ? fn.headerLine : Math.max(0, step.line - 15);
        const fnEnd = fn ? fn.endLine : Math.min((info?.lines ?? step.line + 1) - 1, step.line + 15);
        const view: StepView = {
            file: step.file,
            line: step.line,
            fnName: fn?.name ?? step.frameName,
            fnStart,
            fnEnd,
            depth: step.depth,
            arrays: [],
            ints: [],
            others: Object.entries(step.snapshot.others),
        };
        const snap = step.snapshot;
        let code: CodeAnalysis | undefined;
        if (info) {
            const key = `${fnStart}-${fnEnd}`;
            code = info.analyses.get(key);
            if (!code) info.analyses.set(key, (code = analyze(info.source.text, info.source.lang, fnStart, fnEnd)));
        }
        const referenced = (name: string) => !code || code.referenced.has(name);

        const ownersOfIndex = new Map<string, Set<string>>();
        code?.indexVars.forEach((vars, array) => vars.forEach(v => {
            if (!ownersOfIndex.has(v)) ownersOfIndex.set(v, new Set());
            ownersOfIndex.get(v)!.add(array);
        }));

        const pointerNames = new Set<string>();
        for (const data of Object.values(snap.arrays)) {
            if (!referenced(data.name)) continue; // only arrays this function touches
            const subscripts = code?.indexVars.get(data.name) ?? new Set<string>();
            const pointers: PointerView[] = [];
            for (const [name, value] of Object.entries(snap.ints)) {
                if (!referenced(name)) continue;
                const indexesThis = subscripts.has(name);
                const indexesOther = ownersOfIndex.has(name) && !indexesThis;
                const looksLikePointer = POINTER_NAME.test(name) && !indexesOther;
                if (!indexesThis && !looksLikePointer) continue;
                if (value < -1 || value > data.length) continue;
                pointers.push({ name, index: value, prev: prev?.ints[name], color: colorFor(name) });
                pointerNames.add(name);
            }
            pointers.sort((a, b) => a.index - b.index || a.name.localeCompare(b.name));
            const changed: number[] = [];
            const before = prev?.arrays[data.name];
            if (before) {
                const n = Math.min(before.values.length, data.values.length);
                for (let i = 0; i < n; i++) if (before.values[i] !== data.values[i]) changed.push(i);
                for (let i = before.values.length; i < data.values.length; i++) changed.push(i); // appended
            }
            const anchor = Math.min(Math.max(code?.anchorLine.get(data.name) ?? fnStart, fnStart), fnEnd);
            view.arrays.push({ ...data, pointers, changed, anchor });
        }
        // Arrays with pointers first, in the order they appear in the code.
        view.arrays.sort((a, b) => a.anchor - b.anchor || (b.pointers.length ? 1 : 0) - (a.pointers.length ? 1 : 0));

        for (const [name, value] of Object.entries(snap.ints)) {
            if (!referenced(name)) continue;
            view.ints.push({ name, value, prev: prev?.ints[name], color: pointerNames.has(name) ? colorFor(name) : undefined });
        }
        view.others = view.others.filter(([name]) => referenced(name));
        return view;
    });
}
