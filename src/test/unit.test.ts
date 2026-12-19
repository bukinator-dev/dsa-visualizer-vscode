import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { analyze, blank, listFunctions } from '../core/analysis';
import { asString, looksLikeSequence, parseInt_, parseListLiteral } from '../core/reader';
import { isTest, rustTarget, userFileFilter } from '../core/targets';
import { buildViews } from '../core/views';

test('ints from every debugger', () => {
    assert.equal(parseInt_('5', 'int'), 5);
    assert.equal(parseInt_('-3', 'i32'), -3);
    assert.equal(parseInt_('(int) 7', undefined), 7);
    assert.equal(parseInt_('5usize', undefined), 5);
    assert.equal(parseInt_('True', 'bool'), undefined);
    assert.equal(parseInt_('3.5', 'float'), undefined);
    assert.equal(parseInt_('97', 'char'), undefined);
});

test('strings and sequences', () => {
    assert.equal(asString("'abc'", 'str'), 'abc');
    assert.equal(asString('"racecar"', 'string'), 'racecar');
    assert.equal(asString('"x"', 'alloc::string::String'), 'x');
    assert.equal(asString('[1, 2]', 'list'), undefined);
    assert.ok(looksLikeSequence('[1, 2, 3]', 'list'));
    assert.ok(looksLikeSequence('[]int len: 3, cap: 3, [1,2,3]', '[]int'));
    assert.ok(looksLikeSequence('(3) vec![1, 2, 3]', 'alloc::vec::Vec<i32, alloc::alloc::Global>'));
    assert.ok(!looksLikeSequence("{'a': 1}", 'dict'));
    assert.ok(!looksLikeSequence('map[string]int len: 1', 'map[string]int'));
    assert.deepEqual(parseListLiteral('a', "['h', 'i']")?.values, ['h', 'i']);
    assert.deepEqual(parseListLiteral('a', '[[1, 2], [3]]')?.values, ['[1, 2]', '[3]']);
});

test('comments and strings do not count as code', () => {
    const py = 'x = "a[i]" # nums[j]\ny = 1';
    assert.equal(blank(py, 'python').includes('nums'), false);
    const rs = "fn f<'a>(s: &'a str) { let c = '{'; }";
    const fns = listFunctions(rs, 'rust');
    assert.equal(fns.length, 1);
    assert.equal(fns[0].endLine, 0);
});

test('subscripts link pointers to arrays', () => {
    const src = [
        'def f(nums, s):',
        '    i, j = 0, len(nums) - 1',
        '    while i < j:',
        '        if nums[i] + nums[j - 1] > 0 and s[k] == "x":',
        '            pass',
    ].join('\n');
    const a = analyze(src, 'python', 0, 4);
    assert.deepEqual([...a.indexVars.get('nums')!].sort(), ['i', 'j']);
    assert.deepEqual([...a.indexVars.get('s')!], ['k']);
    assert.equal(a.anchorLine.get('nums'), 0);
});

test('java methods and go receivers are found', () => {
    const java = [
        'class Solution {',
        '    public int[] twoSum(int[] nums, int target) {',
        '        if (nums.length == 0) { return new int[0]; }',
        '        return nums;',
        '    }',
        '}',
    ].join('\n');
    const fns = listFunctions(java, 'java');
    assert.deepEqual(fns.map(f => [f.name, f.headerLine, f.endLine, f.container]), [['twoSum', 1, 4, 'Solution']]);
    const go = 'package x\n\nfunc (s *Solver) Run(a []int) int {\n\treturn 0\n}\n';
    assert.deepEqual(listFunctions(go, 'go').map(f => [f.name, f.bodyLine, f.endLine]), [['Run', 3, 4]]);
});

test('tests are recognised', () => {
    const rs = '#[cfg(test)]\nmod tests {\n    #[test]\n    fn it_works() {\n        assert!(true);\n    }\n}\n';
    const fn = listFunctions(rs, 'rust')[0];
    assert.ok(isTest('rust', '/x/src/lib.rs', rs, fn));
    const py = 'class TestX:\n    def test_a(self):\n        pass\n';
    assert.ok(isTest('python', '/x/test_a.py', py, listFunctions(py, 'python')[0]));
});

test('rust targets and user files', () => {
    const root = path.resolve(__dirname, '..', '..', 'samples', 'rust');
    const t = rustTarget(path.join(root, 'src', 'lib.rs'));
    assert.deepEqual(t.cargoArgs, ['--lib']);
    assert.deepEqual(t.modulePath, []);
    const isUser = userFileFilter('/home/me/proj');
    assert.ok(isUser('/home/me/proj/src/lib.rs'));
    assert.ok(!isUser('/home/me/proj/.venv/lib/python3.12/site-packages/x.py'));
    assert.ok(!isUser('/rustc/abc/library/core/src/cmp.rs'));
    assert.ok(!isUser('<string>'));
});

test('views put pointers on the arrays they index', () => {
    const src = 'def f(a):\n    lo, hi = 0, len(a) - 1\n    mid = (lo + hi) // 2\n    total = 99\n    return a[mid]\n';
    const steps = [0, 1].map(k => ({
        file: '/p/f.py', line: 2, frameName: 'f', depth: 1,
        snapshot: { ints: { lo: 0, hi: 4 - k, mid: 2, total: 99 }, arrays: { a: { name: 'a', values: ['1', '2', '3', '4', '5'], length: 5, isString: false } }, others: {} },
    }));
    const views = buildViews(steps, () => ({ text: src, lang: 'python' }));
    const a = views[1].arrays[0];
    assert.deepEqual(a.pointers.map(p => p.name), ['lo', 'mid', 'hi']);
    assert.equal(a.pointers.find(p => p.name === 'hi')!.prev, 4);
    assert.equal(a.anchor, 0);
});
