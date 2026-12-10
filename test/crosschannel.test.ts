// The cross-channel report: every ad channel side by side, and a budget move only when one channel clearly converts
// cheaper than another that has running budgets to move.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crossChannel, type ChannelInput } from '../src/mediabuying.ts';

const ch = (channel: string, x: Partial<ChannelInput>): ChannelInput => ({ channel, name: channel, account: null, error: null, days: 30, spend: 0, clicks: 0, impressions: 0, conversions: 0, runningDaily: 0, ...x });

test('rows carry per-day spend, rates, cost per conversion and share of spend', () => {
  const r = crossChannel([ch('meta', { days: 28, spend: 560, clicks: 700, impressions: 70000, conversions: 28 }), ch('google', { spend: 900, clicks: 300, impressions: 6000, conversions: 9 })]);
  assert.deepEqual(r.rows.map(x => [x.channel, x.perDay, x.cpc, x.ctr, x.cpa, x.share]), [['meta', 20, 0.8, 1, 20, 40], ['google', 30, 3, 5, 100, 60]]);
  assert.equal(r.totalPerDay, 50);
  assert.equal(r.best, 'meta');
  assert.equal(r.suggestion, null, 'Google has no running Ordix budget to move');
});

test('suggests moving a quarter of the dearer channel’s running budget to the cheapest one', () => {
  const r = crossChannel([ch('meta', { days: 28, spend: 560, conversions: 28, runningDaily: 20 }), ch('google', { spend: 900, conversions: 9, runningDaily: 40 }), ch('tiktok', { spend: 300, conversions: 10, runningDaily: 10 })]);
  assert.deepEqual([r.suggestion!.from, r.suggestion!.to, r.suggestion!.amount], ['google', 'meta', 10]);
  assert.match(r.suggestion!.reason, /5× what meta pays/);
});

test('a channel spending with no conversions is the first to move from; too few conversions aren’t compared; errors are shown, not counted', () => {
  const r = crossChannel([ch('google', { spend: 400, conversions: 10, runningDaily: 15 }), ch('linkedin', { spend: 640, conversions: 0, runningDaily: 50 }),
    ch('tiktok', { spend: 50, conversions: 1, runningDaily: 10 }), ch('microsoft', { error: 'Reconnect', spend: 999 })]);
  assert.deepEqual([r.suggestion!.from, r.suggestion!.to, r.suggestion!.amount], ['linkedin', 'google', 13]);
  assert.match(r.suggestion!.reason, /no conversions/);
  assert.equal(r.rows.find(x => x.channel === 'microsoft')!.share, null);
  assert.equal(r.totalPerDay, Math.round((400 + 640 + 50) / 30 * 100) / 100);
  assert.equal(crossChannel([ch('google', { spend: 100, conversions: 2, runningDaily: 5 }), ch('tiktok', { spend: 900, runningDaily: 30 })]).suggestion, null, 'nothing proven cheap yet');
});
