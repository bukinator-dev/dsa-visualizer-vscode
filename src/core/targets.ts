/**
 * Decides what to run for "Run with Arrows": the test the cursor is in, a test that calls the function the
 * cursor is in, or the file as a program; and builds the debug configuration for each language's debugger
 * (debugpy, Go/Delve, CodeLLDB, Java).
 */
import * as fs from 'fs';
import * as path from 'path';
import { FunctionInfo, Lang, listFunctions } from './analysis';

export interface RunTarget {
    /** Shown in the quick pick and the status bar. */
    label: string;
    config: { type: string; request: string; name: string; [key: string]: unknown };
}

export interface TestRef {
    file: string;
    fn: FunctionInfo;
}

// ------------------------------------------------------------------ tests

export function isTest(lang: Lang, file: string, text: string, fn: FunctionInfo): boolean {
    const lines = text.split('\n');
    switch (lang) {
        case 'python':
            return /^test/.test(fn.name) && (!fn.container || /^Test|Test$|Tests$/.test(fn.container) || /test/i.test(path.basename(file)));
        case 'go':
            return /_test\.go$/.test(file) && /^Test[A-Z_0-9]?/.test(fn.name);
        case 'rust':
            return attributesAbove(lines, fn.headerLine).some(a => /^#\[(tokio::)?test\b/.test(a) || /^#\[rstest\b/.test(a));
        case 'java':
            return attributesAbove(lines, fn.headerLine).some(a => /^@(Test|ParameterizedTest|RepeatedTest)\b/.test(a))
                || /@Test\b/.test(lines[fn.headerLine]);
    }
}

function attributesAbove(lines: string[], line: number): string[] {
    const out: string[] = [];
    for (let i = line - 1; i >= 0; i--) {
        const t = lines[i].trim();
        if (t.startsWith('#[') || t.startsWith('@')) out.push(t);
        else if (t.startsWith('//') || t.startsWith('///') || t === '') { if (t === '' && out.length) break; }
        else break;
    }
    return out;
}

/** Files that may hold tests for `file`: itself and its usual test siblings. */
export function candidateTestFiles(lang: Lang, file: string): string[] {
    const dir = path.dirname(file);
    const base = path.basename(file).replace(/\.\w+$/, '');
    const out = new Set<string>([file]);
    const add = (p: string) => { if (fs.existsSync(p)) out.add(p); };
    const listDir = (d: string, re: RegExp) => {
        try { for (const f of fs.readdirSync(d)) if (re.test(f)) out.add(path.join(d, f)); } catch { /* none */ }
    };
    switch (lang) {
        case 'python':
            add(path.join(dir, `test_${base}.py`));
            add(path.join(dir, `${base}_test.py`));
            add(path.join(dir, 'tests', `test_${base}.py`));
            add(path.join(path.dirname(dir), 'tests', `test_${base}.py`));
            break;
        case 'go':
            listDir(dir, /_test\.go$/);
            break;
        case 'rust': {
            const crate = findUp(dir, 'Cargo.toml');
            if (crate) listDir(path.join(crate, 'tests'), /\.rs$/);
            break;
        }
        case 'java':
            add(file.replace(/[\\/]main[\\/]java[\\/]/, `${path.sep}test${path.sep}java${path.sep}`).replace(/\.java$/, 'Test.java'));
            add(path.join(dir, `${base}Test.java`));
            break;
    }
    return [...out];
}

/** Tests in the candidate files whose body mentions `name` (as a call or method call). */
export function testsCalling(lang: Lang, file: string, name: string, read: (f: string) => string | undefined): TestRef[] {
    const out: TestRef[] = [];
    const call = new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\s*[(!<]`);
    for (const f of candidateTestFiles(lang, file)) {
        const text = read(f);
        if (text === undefined) continue;
        const lines = text.split('\n');
        for (const fn of listFunctions(text, lang)) {
            if (fn.name === name || !isTest(lang, f, text, fn)) continue;
            const body = lines.slice(fn.bodyLine, fn.endLine + 1).join('\n');
            if (call.test(body)) out.push({ file: f, fn });
        }
    }
    return out;
}

// ------------------------------------------------------------------ debug configurations

export function findUp(dir: string, marker: string): string | undefined {
    let d = dir;
    while (true) {
        if (fs.existsSync(path.join(d, marker))) return d;
        const parent = path.dirname(d);
        if (parent === d) return undefined;
        d = parent;
    }
}

const NAME = 'DSA Visualizer';

export function testTarget(lang: Lang, test: TestRef, root: string, read: (f: string) => string | undefined): RunTarget {
    const { file, fn } = test;
    switch (lang) {
        case 'python': {
            const text = read(file) ?? '';
            const usesUnittest = /^\s*(import unittest|from unittest)/m.test(text) && !/^\s*import pytest/m.test(text);
            if (usesUnittest && fn.container) {
                const rel = path.relative(root, file).replace(/\.py$/, '').split(path.sep).join('.');
                return {
                    label: `${fn.container}.${fn.name}`,
                    config: {
                        type: 'debugpy', request: 'launch', name: NAME, module: 'unittest',
                        args: [`${rel}.${fn.container}.${fn.name}`], cwd: root, justMyCode: true, console: 'internalConsole',
                    },
                };
            }
            const id = [file, fn.container, fn.name].filter(Boolean).join('::');
            return {
                label: [fn.container, fn.name].filter(Boolean).join('::'),
                config: {
                    type: 'debugpy', request: 'launch', name: NAME, module: 'pytest',
                    args: [id, '-q', '-p', 'no:cacheprovider'], cwd: root, justMyCode: true, console: 'internalConsole',
                },
            };
        }
        case 'go':
            return {
                label: fn.name,
                config: {
                    type: 'go', request: 'launch', name: NAME, mode: 'test', program: path.dirname(file),
                    args: ['-test.run', `^${fn.name}$`, '-test.count', '1'],
                },
            };
        case 'rust': {
            const { crateDir, cargoArgs, modulePath } = rustTarget(file);
            const testPath = [...modulePath, ...(fn.modules ?? []), fn.name].join('::');
            return {
                label: testPath,
                config: {
                    type: 'lldb', request: 'launch', name: NAME, cwd: crateDir,
                    cargo: { args: ['test', '--no-run', ...cargoArgs], cwd: crateDir },
                    args: [testPath, '--exact', '--nocapture', '--test-threads=1'],
                },
            };
        }
        case 'java':
            return programTarget('java', file, root);
    }
}

export function programTarget(lang: Lang, file: string, root: string): RunTarget {
    const label = path.basename(file);
    switch (lang) {
        case 'python':
            return { label, config: { type: 'debugpy', request: 'launch', name: NAME, program: file, cwd: root, justMyCode: true, console: 'internalConsole' } };
        case 'go':
            return { label, config: { type: 'go', request: 'launch', name: NAME, mode: 'debug', program: path.dirname(file) } };
        case 'rust': {
            const { crateDir, cargoArgs } = rustTarget(file, true);
            return { label, config: { type: 'lldb', request: 'launch', name: NAME, cwd: crateDir, cargo: { args: ['build', ...cargoArgs], cwd: crateDir } } };
        }
        case 'java':
            return { label, config: { type: 'java', request: 'launch', name: NAME, mainClass: file, cwd: root, console: 'internalConsole' } };
    }
}

/** Which cargo target holds `file`, and its module path inside that target. */
export function rustTarget(file: string, run = false): { crateDir: string; cargoArgs: string[]; modulePath: string[] } {
    const crateDir = findUp(path.dirname(file), 'Cargo.toml') ?? path.dirname(file);
    const rel = path.relative(crateDir, file).split(path.sep);
    const stem = (s: string) => s.replace(/\.rs$/, '');
    if (rel[0] === 'tests') return { crateDir, cargoArgs: ['--test', stem(rel[1])], modulePath: rel.slice(2).map(stem) };
    if (rel[0] === 'examples') return { crateDir, cargoArgs: ['--example', stem(rel[1])], modulePath: [] };
    if (rel[0] === 'src' && rel[1] === 'bin') {
        const bin = stem(rel[2]);
        return { crateDir, cargoArgs: ['--bin', rel.length > 3 ? rel[2] : bin], modulePath: rel.length > 3 ? moduleOf(rel.slice(3)) : [] };
    }
    const hasLib = fs.existsSync(path.join(crateDir, 'src', 'lib.rs'));
    const isMain = rel[0] === 'src' && rel[1] === 'main.rs';
    const cargoArgs = run || isMain || !hasLib ? ['--bins'] : ['--lib'];
    return { crateDir, cargoArgs, modulePath: rel[0] === 'src' ? moduleOf(rel.slice(1)) : [] };
}

function moduleOf(parts: string[]): string[] {
    const mods = parts.map(p => p.replace(/\.rs$/, ''));
    const last = mods[mods.length - 1];
    if (last === 'lib' || last === 'main' || last === 'mod') mods.pop();
    return mods;
}

/** Library and generated code that the recorder steps out of. */
const NOT_USER = /[\\/](site-packages|dist-packages|node_modules|vendor|target|\.venv|venv|\.cargo|\.rustup|pkg[\\/]mod|lib[\\/]python\d)[\\/]/i;

export function userFileFilter(root: string): (p: string) => boolean {
    const norm = (p: string) => path.resolve(p).replace(/\\/g, '/').toLowerCase();
    const r = norm(root).replace(/\/?$/, '/');
    return (p: string) => {
        if (!p || p.startsWith('<')) return false;
        const n = norm(p);
        return n.startsWith(r) && !NOT_USER.test(n.slice(r.length - 1));
    };
}
