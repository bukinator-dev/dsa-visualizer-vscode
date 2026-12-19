/**
 * Records the samples under real debuggers (debugpy, Delve, CodeLLDB) and checks the replay views.
 * Each test is skipped when its debugger is not installed. Set DSA_TRACE=1 to print every step.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { functionAt, langOf, listFunctions } from '../core/analysis';
import { record } from '../core/recorder';
import { buildViews, StepView } from '../core/views';
import { userFileFilter } from '../core/targets';
import { DapClient } from './dapClient';

const SAMPLES = path.resolve(__dirname, '..', '..', 'samples');
const CODELLDB = process.env.CODELLDB ?? '/tmp/adapters/codelldb/extension/adapter/codelldb';
const DLV = process.env.DLV ?? path.join(os.homedir(), 'go', 'bin', 'dlv');

function has(cmd: string, args: string[]): boolean {
    try { execFileSync(cmd, args, { stdio: 'ignore' }); return true; } catch { return false; }
}

function bodyLineOf(file: string, fnName: string): number {
    const text = fs.readFileSync(file, 'utf8');
    const fn = listFunctions(text, langOf(file)!).find(f => f.name === fnName);
    assert.ok(fn, `no function ${fnName} in ${file}`);
    return fn.bodyLine + 1; // DAP lines are 1-based
}

async function run(client: DapClient, adapterID: string, launch: object, bp: { file: string; line: number }, root: string) {
    try {
        await client.start(adapterID, launch, [bp]).catch(e => { throw new Error(e.message + '\n' + client.output + client.log.join('')); });
        const rec = await record(client, { isUserFile: userFileFilter(root), maxSteps: 500, firstStopTimeoutMs: 120000 });
        const views = buildViews(rec.steps, f => {
            try { return { text: fs.readFileSync(f, 'utf8'), lang: langOf(f)! }; } catch { return undefined; }
        });
        if (process.env.DSA_DUMP) {
            const sources: Record<string, string[]> = {};
            for (const v of views) sources[v.file] ??= fs.readFileSync(v.file, 'utf8').split(/\r?\n/);
            fs.writeFileSync(path.join(process.env.DSA_DUMP, `${adapterID}.json`), JSON.stringify({ title: 'sample', steps: views, sources }));
        }
        if (process.env.DSA_TRACE) {
            for (const v of views) {
                console.log(`${path.basename(v.file)}:${v.line + 1} ${v.fnName} d${v.depth} ` +
                    v.arrays.map(a => `${a.name}[${a.values.join(',')}]{${a.pointers.map(p => `${p.name}=${p.index}`).join(' ')}}`).join(' ') +
                    ' ints:' + v.ints.map(i => `${i.name}=${i.value}`).join(','));
            }
            console.log('ended by', rec.endedBy);
        }
        return { rec, views };
    } finally {
        await client.close();
    }
}

function pointersOf(views: StepView[], array: string): Set<string> {
    const names = new Set<string>();
    for (const v of views) for (const a of v.arrays) if (a.name === array) a.pointers.forEach(p => names.add(p.name));
    return names;
}

test('python: two pointers under debugpy', { skip: !has('python3', ['-c', 'import debugpy']) && 'debugpy not installed' }, async () => {
    const root = path.join(SAMPLES, 'python');
    const file = path.join(root, 'two_pointers.py');
    const client = DapClient.stdio('python3', ['-m', 'debugpy.adapter']);
    const { rec, views } = await run(client, 'debugpy', {
        program: file, cwd: root, justMyCode: true, console: 'internalConsole', python: ['python3'],
    }, { file, line: bodyLineOf(file, 'twoSum') }, root);
    assert.ok(rec.steps.length > 10, `only ${rec.steps.length} steps`);
    const ptrs = pointersOf(views, 'numbers');
    assert.ok(ptrs.has('left') && ptrs.has('right'), `pointers: ${[...ptrs]}`);
    // reverseString runs after twoSum: its list of chars gets i and j.
    const s = views.filter(v => v.arrays.some(a => a.name === 's'));
    assert.ok(s.length > 0, 'no steps showing s');
    assert.ok(pointersOf(views, 's').has('i'));
    const last = s[s.length - 1].arrays.find(a => a.name === 's')!;
    assert.deepEqual(last.values, ['o', 'l', 'l', 'e', 'h']);
});

test('go: binary search under Delve', { skip: !fs.existsSync(DLV) && 'dlv not installed' }, async () => {
    const root = path.join(SAMPLES, 'go');
    const file = path.join(root, 'search.go');
    const port = 40000 + Math.floor(Math.random() * 1000);
    const client = await DapClient.tcp(DLV, ['dap', '--listen', `127.0.0.1:${port}`], port, root);
    const { rec, views } = await run(client, 'go', {
        mode: 'test', program: root, cwd: root, args: ['-test.run', '^TestSearch$', '-test.count', '1'],
    }, { file, line: bodyLineOf(file, 'search') }, root);
    assert.ok(rec.steps.length > 5, `only ${rec.steps.length} steps`);
    const ptrs = pointersOf(views, 'nums');
    assert.ok(ptrs.has('lo') && ptrs.has('hi') && ptrs.has('mid'), `pointers: ${[...ptrs]}`);
    const nums = views.flatMap(v => v.arrays).find(a => a.name === 'nums')!;
    assert.deepEqual(nums.values, ['-1', '0', '3', '5', '9', '12']);
});

test('go: string with two pointers under Delve', { skip: !fs.existsSync(DLV) && 'dlv not installed' }, async () => {
    const root = path.join(SAMPLES, 'go');
    const file = path.join(root, 'search.go');
    const port = 41000 + Math.floor(Math.random() * 1000);
    const client = await DapClient.tcp(DLV, ['dap', '--listen', `127.0.0.1:${port}`], port, root);
    const { views } = await run(client, 'go', {
        mode: 'test', program: root, cwd: root, args: ['-test.run', '^TestPalindrome$', '-test.count', '1'],
    }, { file, line: bodyLineOf(file, 'isPalindrome') }, root);
    const s = views.flatMap(v => v.arrays).find(a => a.name === 's');
    assert.ok(s, 'no s');
    assert.equal(s.values.join(''), 'racecar');
    assert.ok(pointersOf(views, 's').has('left'));
});

test('rust: two pointers under CodeLLDB', { skip: !fs.existsSync(CODELLDB) && 'codelldb not installed' }, async () => {
    const root = path.join(SAMPLES, 'rust');
    const file = path.join(root, 'src', 'lib.rs');
    const out = execFileSync('cargo', ['test', '--no-run', '--lib', '--message-format=json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const exe = out.split('\n').filter(Boolean).map(l => JSON.parse(l)).find(m => m.reason === 'compiler-artifact' && m.executable && m.profile?.test)?.executable;
    assert.ok(exe, 'no test executable');
    const port = 42000 + Math.floor(Math.random() * 1000);
    const client = await DapClient.tcp(CODELLDB, ['--port', String(port)], port);
    const { rec, views } = await run(client, 'lldb', {
        program: exe, args: ['tests::test_max_area', '--exact', '--nocapture', '--test-threads=1'], cwd: root,
        sourceLanguages: ['rust'],
    }, { file, line: bodyLineOf(file, 'max_area') }, root);
    assert.ok(rec.steps.length > 5, `only ${rec.steps.length} steps`);
    const ptrs = pointersOf(views, 'height');
    assert.ok(ptrs.has('left') && ptrs.has('right'), `pointers: ${[...ptrs]}`);
    const height = views.flatMap(v => v.arrays).find(a => a.name === 'height')!;
    assert.deepEqual(height.values, ['1', '8', '6', '2', '5', '4', '8', '3', '7']);
});

test('analysis finds functions in every language', () => {
    const py = fs.readFileSync(path.join(SAMPLES, 'python', 'two_pointers.py'), 'utf8');
    assert.equal(functionAt(py, 'python', 4)?.name, 'twoSum');
    assert.equal(functionAt(py, 'python', 4)?.container, 'Solution');
    const go = fs.readFileSync(path.join(SAMPLES, 'go', 'search.go'), 'utf8');
    assert.equal(functionAt(go, 'go', 6)?.name, 'search');
    const rs = fs.readFileSync(path.join(SAMPLES, 'rust', 'src', 'lib.rs'), 'utf8');
    const t = listFunctions(rs, 'rust').find(f => f.name === 'test_max_area')!;
    assert.deepEqual(t.modules, ['tests']);
});
