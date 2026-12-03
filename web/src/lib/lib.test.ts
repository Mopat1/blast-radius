import { describe, expect, it } from 'vitest';
import { blastElements, callersByHop, indexGraph, pytestCommand, searchSymbols } from './graph';
import { checkRepoUrl, parseNote } from './format';
import type { Impact, IRGraph } from './types';

const g: IRGraph = {
  language: 'python', root: '/r',
  nodes: [
    { id: 'app.tax', kind: 'module', name: 'tax', file: 'app/tax.py', line: 1 },
    { id: 'app.tax.calc_tax', kind: 'function', name: 'calc_tax', file: 'app/tax.py', line: 1 },
    { id: 'app.cart.total', kind: 'function', name: 'total', file: 'app/cart.py', line: 3 },
    { id: 'app.api.checkout', kind: 'function', name: 'checkout', file: 'app/api.py', line: 9 },
    { id: 'endpoint:POST /checkout', kind: 'api_endpoint', name: 'POST /checkout', file: 'app/api.py', line: 8 },
    { id: 'tests.test_tax', kind: 'module', name: 'test_tax', file: 'tests/test_tax.py', line: 1 },
    { id: 'tests.test_tax.TestTax.test_rate', kind: 'test', name: 'test_rate', file: 'tests/test_tax.py', line: 4 },
  ],
  edges: [
    { src: 'app.cart.total', dst: 'app.tax.calc_tax', kind: 'CALLS' },
    { src: 'app.api.checkout', dst: 'app.cart.total', kind: 'CALLS' },
    { src: 'app.api.checkout', dst: 'endpoint:POST /checkout', kind: 'EXPOSES' },
    { src: 'tests.test_tax.TestTax.test_rate', dst: 'app.tax.calc_tax', kind: 'TESTS' },
  ],
};
const ix = indexGraph(g);
const impact: Impact = {
  ambiguous: false, target: 'app.tax.calc_tax',
  affected_functions: ['app.api.checkout', 'app.cart.total'], affected_files: ['app/api.py', 'app/cart.py', 'app/tax.py'],
  affected_endpoints: ['endpoint:POST /checkout'], affected_tests: ['tests.test_tax.TestTax.test_rate'],
  coupled_files: [], call_depth: 2, risk_score: 1.3, risk_level: 'LOW',
  depths: { 'app.cart.total': 1, 'app.api.checkout': 2 },
  risk_breakdown: { callers: 0.8, endpoints: 0.3, tests: 0.2, depth: 0.2, coupled: 0 },
};

describe('graph', () => {
  it('places symbols on rings by hop distance', () => {
    const b = blastElements(ix, impact);
    expect(b.levels.get('app.tax.calc_tax')).toBe(0);
    expect(b.levels.get('app.cart.total')).toBe(1);
    expect(b.levels.get('app.api.checkout')).toBe(2);
    expect(b.levels.get('endpoint:POST /checkout')).toBe(3);        // one ring outside its function
    expect(b.levels.get('tests.test_tax.TestTax.test_rate')).toBe(1); // one ring outside the code it tests
    expect(b.rings.map((r) => r.level)).toEqual([1, 2, 3]);
    expect(b.rings[0].r).toBeLessThan(b.rings[1].r);
  });

  it('groups callers by hop', () => {
    expect(callersByHop(impact)).toEqual([[1, ['app.cart.total']], [2, ['app.api.checkout']]]);
  });

  it('builds runnable pytest node ids', () => {
    expect(pytestCommand(ix, impact.affected_tests)).toBe('pytest tests/test_tax.py::TestTax::test_rate');
  });

  it('ranks exact leaf matches first', () => {
    expect(searchSymbols(ix, 'total')[0].id).toBe('app.cart.total');
  });
});

describe('format', () => {
  const hosts = ['github.com', 'gitlab.com'];
  it('accepts public https repos and derives a name', () => {
    expect(checkRepoUrl('https://github.com/pallets/click.git', hosts)).toEqual({ ok: true, url: 'https://github.com/pallets/click', name: 'click' });
  });
  it.each(['http://github.com/a/b', 'https://tok@github.com/a/b', 'https://evil.com/a/b', 'https://github.com/a', 'javascript:alert(1)'])(
    'rejects %s', (u) => expect(checkRepoUrl(u, hosts).ok).toBe(false));

  it('parses the AI note template and drops "none" bullets', () => {
    const s = parseNote('SUMMARY: touches checkout\nRISK: low\nTESTS FIRST:\n- test_rate\nWATCH OUT:\n- none');
    expect(s.map((x) => x.title)).toEqual(['Summary', 'Why this risk level', 'Run these tests first', 'Watch out for']);
    expect(s[2].bullets).toEqual(['test_rate']);
    expect(s[3].bullets).toEqual([]);
  });
});
