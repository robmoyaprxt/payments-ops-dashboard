import test from 'node:test';
import assert from 'node:assert/strict';
import { minuteState } from './coverage.ts';

const MIN = Date.parse('2026-12-29T20:00:00Z');
const past = (o: { he: number; drops?: boolean; hasEvents?: boolean }) => minuteState({ he: o.he, drops: o.drops ?? false, hasEvents: o.hasEvents ?? true, minuteStartMs: MIN, nowMs: MIN + 120000 });

test('a minute is complete with at least 10 of 12 health events and no drops (R-VIEW-09)', () => {
  assert.equal(past({ he: 12 }), 'complete');
  assert.equal(past({ he: 10 }), 'complete');
  assert.equal(past({ he: 9 }), 'partial');
});

test('drops make a minute partial, whatever its health events', () => {
  assert.equal(past({ he: 12, drops: true }), 'partial');
});

test('a minute with events but no health events is partial, never zero; with neither it has no data', () => {
  assert.equal(past({ he: 0, hasEvents: true }), 'partial');
  assert.equal(past({ he: 0, hasEvents: false }), 'no_data');
});

test('for the current minute only the health events due so far are required', () => {
  const at = (s: number, he: number) => minuteState({ he, drops: false, hasEvents: true, minuteStartMs: MIN, nowMs: MIN + s * 1000 });
  assert.equal(at(30, 5), 'complete');    // 6 due, 10/12 of 6 rounded down is 5
  assert.equal(at(30, 4), 'partial');
  assert.equal(at(59, 9), 'complete');    // 11 due, requires 9
});

test('in the first 5 s of the current minute nothing is due yet, so it is not marked partial', () => {
  const at = (s: number, he: number, drops = false) => minuteState({ he, drops, hasEvents: true, minuteStartMs: MIN, nowMs: MIN + s * 1000 });
  assert.equal(at(2, 0), 'complete');
  assert.equal(at(2, 0, true), 'partial');
  assert.equal(at(6, 0), 'partial');   // one was due and none arrived
});
