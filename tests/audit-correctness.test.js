/** Regression coverage for calendar dates, key collisions, filters, calculated columns, restore, and export sanitization. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { detectDateAmbiguity, createDataset, restoreOriginalDataset, SEMANTIC_TYPES } from '../js/data-model.js';
import { profileDataset } from '../js/profiler.js';
import { applyTransformation } from '../js/transforms.js';
import { evaluateValidationRule, VALIDATION_RULE_TYPES } from '../js/validation.js';
import { escapeDelimitedCell, exportToDelimitedText, exportToDataSenseJson } from '../js/exporters.js';

function dataset(columnNames, rawRows, extra = {}) {
  return createDataset({ title: 'Correctness fixture', columnNames, rawRows, ...extra });
}

test('impossible calendar dates and clock times are not treated as valid', () => {
  for (const value of ['2026-02-31', '2026-02-29', '2026-04-31', '31/02/2026', '02/31/2026', '29/02/2025']) {
    const result = detectDateAmbiguity(value);
    assert.equal(result.valid, false, value);
  }
  assert.equal(detectDateAmbiguity('2024-02-29').valid, true);
  assert.equal(detectDateAmbiguity('29/02/2024').isoValue, '2024-02-29');
  assert.equal(detectDateAmbiguity('2026-01-01T25:00:00').valid, false);
  assert.equal(detectDateAmbiguity('2026-01-01T12:99:00').valid, false);
  assert.equal(detectDateAmbiguity('2026-01-01T12:30:00').valid, true);

  const ds = dataset(['event_date'], [['2026-02-31'], ['31/02/2026'], ['2026-08-15']], {
    columnOverrides: { event_date: { confirmedType: 'date', semanticType: 'date' } }
  });
  assert.equal(ds.rows[0].cells[ds.columns[0].id].validationState, 'INVALID_DATE');
  assert.equal(ds.rows[1].cells[ds.columns[0].id].validationState, 'INVALID_DATE');
  assert.equal(ds.rows[2].cells[ds.columns[0].id].validationState, 'VALID');
});

test('duplicate detection and deduplication do not collide on delimiter-containing values', () => {
  const ds = dataset(['a', 'b'], [
    ['x', 'y||PRESENT:z'],
    ['x||PRESENT:y', 'z'],
    ['keep', 'me']
  ]);
  const profile = profileDataset(ds);
  assert.equal(profile.exactDuplicateRowCount, 0);

  applyTransformation(ds, 'DEDUPLICATE_EXACT', { strategy: 'keep_first' });
  assert.equal(ds.rows.length, 3);

  const keyed = dataset(['a', 'b'], [['a', 'b||c'], ['a||b', 'c']]);
  applyTransformation(keyed, 'MARK_DUPLICATE_KEYS', { keyColumns: ['a', 'b'] });
  const flagCol = keyed.columns.find(c => c.displayName === 'a_b_dup_flag');
  assert.deepEqual(keyed.rows.map(r => r.cells[flagCol.id].parsed), ['UNIQUE', 'UNIQUE']);
});

test('expression filters treat missing tokens as null rather than raw markers', () => {
  const ds = dataset(['score'], [['10'], ['NA'], ['20']]);
  applyTransformation(ds, 'FILTER_ROWS', { expression: '[score] != null' });
  assert.deepEqual(ds.rows.map(r => r.cells[ds.columns[0].id].raw), ['10', '20']);
});

test('calculated columns keep boolean and text results instead of dropping them on export', () => {
  const textDs = dataset(['name'], [['Ada'], ['Bob']]);
  applyTransformation(textDs, 'ADD_CALCULATED_COLUMN', {
    newColumnName: 'up',
    calcType: 'expression',
    expression: 'UPPER([name])'
  });
  const up = textDs.columns.find(c => c.displayName === 'up');
  assert.equal(up.semanticType, SEMANTIC_TYPES.TEXT);
  assert.deepEqual(textDs.rows.map(r => r.cells[up.id].parsed), ['ADA', 'BOB']);
  assert.match(exportToDelimitedText(textDs), /Ada,ADA/);
  assert.equal(exportToDataSenseJson(textDs).observations[0].up, 'ADA');

  const boolDs = dataset(['a', 'b'], [['3', '1'], ['1', '3']]);
  applyTransformation(boolDs, 'ADD_CALCULATED_COLUMN', {
    newColumnName: 'gt',
    calcType: 'expression',
    expression: '[a] > [b]'
  });
  const gt = boolDs.columns.find(c => c.displayName === 'gt');
  assert.equal(gt.semanticType, SEMANTIC_TYPES.BOOLEAN);
  assert.deepEqual(boolDs.rows.map(r => r.cells[gt.id].parsed), [true, false]);
});

test('cross-field and custom-formula gates fail closed when the expression is missing', () => {
  const ds = dataset(['a'], [['1']]);
  for (const type of [VALIDATION_RULE_TYPES.CROSS_FIELD, VALIDATION_RULE_TYPES.CUSTOM_FORMULA]) {
    const result = evaluateValidationRule(ds, { type, isQualityGate: true });
    assert.equal(result.status, 'FAIL');
  }
});

test('CSV sanitization catches formula triggers after leading whitespace', () => {
  assert.equal(escapeDelimitedCell(' =1+1'), "' =1+1");
  assert.equal(escapeDelimitedCell('-42.5'), '-42.5');
  assert.equal(escapeDelimitedCell(' -42.5'), ' -42.5');
  assert.ok(escapeDelimitedCell('\n=1+1').includes("'"));
});

test('restore original resets validation rules and learned parameters', () => {
  const ds = dataset(['id'], [['1']], {
    validationRules: [{ id: 'r1', type: 'nonmissing', column: 'id' }]
  });
  ds.validationRules.push({ id: 'r2', type: 'uniqueness', column: 'id' });
  ds.learnedParameters.score = { mean: 1 };
  restoreOriginalDataset(ds);
  assert.deepEqual(ds.validationRules, [{ id: 'r1', type: 'nonmissing', column: 'id' }]);
  assert.deepEqual(ds.learnedParameters, {});
});

test('legacy Compass adapter is not loaded and escapes untrusted banner values', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.equal(html.includes('datamend-compass-adapter.js'), false);
  const adapter = readFileSync(new URL('../datamend-compass-adapter.js', import.meta.url), 'utf8');
  assert.match(adapter, /escapeHtml\(handoffId\)/);
  assert.match(adapter, /escapeHtml\(envelope\.targetVariable\)/);
  assert.match(adapter, /safeReturnUrl/);
  assert.equal(adapter.includes('color:#38BDF8;">${handoffId}'), false);
});
