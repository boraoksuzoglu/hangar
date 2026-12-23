import test from 'node:test';
import assert from 'node:assert/strict';
import { isDue, lastSlot, sqlTime } from '../../src/backups/schedule.ts';

const now = Date.parse('2026-12-11T09:00:00Z');
const at = (iso: string) => sqlTime(new Date(iso));

test('a slot with a successful backup is done; one without any attempt is due', () => {
  assert.equal(isDue([], now), true);
  assert.equal(isDue([{ status: 'ok', started_at: at('2026-12-11T00:30:05Z') }], now), false);
  assert.equal(
    isDue(
      [
        { status: 'ok', started_at: at('2026-12-11T01:00:00Z') },
        { status: 'error', started_at: at('2026-12-11T00:30:05Z') },
      ],
      now,
    ),
    false,
  );
});

test('a failed attempt is retried with backoff instead of waiting for the next slot', () => {
  const failed = (...isos: string[]) => isos.map((i) => ({ status: 'error', started_at: at(i) }));
  // One failure 10 minutes ago: wait (15 minutes); 20 minutes ago: due.
  assert.equal(isDue(failed('2026-12-11T08:50:00Z'), now), false);
  assert.equal(isDue(failed('2026-12-11T08:40:00Z'), now), true);
  // Three failures: 60 minutes after the last one.
  assert.equal(isDue(failed('2026-12-11T08:10:00Z', '2026-12-11T07:30:00Z', '2026-12-11T07:00:00Z'), now), false);
  assert.equal(isDue(failed('2026-12-11T07:55:00Z', '2026-12-11T07:30:00Z', '2026-12-11T07:00:00Z'), now), true);
  // Never more than 4 hours apart.
  const many = Array.from({ length: 12 }, (_, i) => new Date(now - (4 * 3600_000 + i * 60_000)).toISOString());
  assert.equal(isDue(failed(...many), now), true);
});

test('a running attempt holds the slot, unless it was abandoned', () => {
  assert.equal(isDue([{ status: 'running', started_at: at('2026-12-11T08:00:00Z') }], now), false);
  assert.equal(isDue([{ status: 'running', started_at: at('2026-12-11T01:00:00Z') }], now), true);
});

test('lastSlot', () => {
  assert.equal(lastSlot('00:30', 'daily', new Date(now))!.toISOString(), '2026-12-11T00:30:00.000Z');
  assert.equal(lastSlot('00:30', '6h', new Date(now))!.toISOString(), '2026-12-11T06:30:00.000Z');
  assert.equal(lastSlot('00:30', 'off', new Date(now)), null);
});
