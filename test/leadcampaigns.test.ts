// Cost per lead and per qualified lead by Meta campaign (leads.ts campaignQuality): pure joining and arithmetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { campaignQuality } from '../src/leads.ts';

test('campaigns join by name; cost per lead and per qualified lead; leads without spend still listed', () => {
  const rows = campaignQuality(
    [{ name: 'Forklift hiring', spend: 600, leads: 30 }, { name: 'Warehouse nights', spend: 300, leads: 25 }, { name: 'Brand video', spend: 50, leads: 0 }],
    [...Array(20).fill({ campaign: 'Forklift hiring', status: 'new' }), ...Array(6).fill({ campaign: 'Forklift hiring', status: 'qualified' }), ...Array(4).fill({ campaign: 'Forklift hiring', status: 'contacted' }),
     ...Array(24).fill({ campaign: 'Warehouse nights', status: 'not_fit' }), { campaign: 'Warehouse nights', status: 'qualified' },
     { campaign: 'Old campaign', status: 'qualified' }, { campaign: '', status: 'new' }]);
  const by = Object.fromEntries(rows.map(r => [r.campaign, r]));
  assert.deepEqual(rows.map(r => r.campaign), ['Forklift hiring', 'Warehouse nights', 'Brand video', 'Old campaign', '(no campaign)']);
  assert.deepEqual([by['Forklift hiring'].leads, by['Forklift hiring'].reached, by['Forklift hiring'].qualified, by['Forklift hiring'].costPerLead, by['Forklift hiring'].costPerQualified, by['Forklift hiring'].qualifiedShare],
    [30, 10, 6, 20, 100, 20]);
  assert.deepEqual([by['Warehouse nights'].costPerLead, by['Warehouse nights'].costPerQualified, by['Warehouse nights'].notFit], [12, 300, 24], 'cheaper leads, dearer qualified ones');
  assert.deepEqual([by['Brand video'].leads, by['Brand video'].costPerLead], [0, null]);
  assert.deepEqual([by['Old campaign'].spend, by['Old campaign'].costPerQualified, by['Old campaign'].qualifiedShare], [null, null, 100]);
  assert.deepEqual(campaignQuality([{ name: 'Idle', spend: 0 }], []), [], 'nothing spent and no leads: left out');
});

test('answer summary: multiple-choice answers per question with qualified share; contact fields and free text left out', async () => {
  const { answerSummary } = await import('../src/leads.ts');
  const lead = (status: string, cert: string, shift: string, extra = '') => ({ form: 'Forklift applicants', status,
    answers: [{ name: 'full_name', value: 'X' }, { name: 'email', value: 'x@example.com' }, { name: 'do_you_have_a_forklift_certification?', value: cert },
      { name: 'preferred_shift', value: shift }, { name: 'tell_us_about_yourself', value: 'note ' + extra }] });
  const out = answerSummary([lead('qualified', 'Yes', 'Nights', '1'), lead('qualified', 'yes', 'Days', '2'), lead('not_fit', 'No', 'Days', '3'),
    lead('new', 'No', 'Nights', '4'), lead('new', 'Yes', 'Days', '5'), ...Array.from({ length: 5 }, (_, i) => lead('new', 'No', 'Days', String(10 + i)))]);
  assert.deepEqual(out.map(q => q.question), ['Do you have a forklift certification?', 'Preferred shift'], 'free text (10 answers) and contact fields left out');
  assert.deepEqual(out[0].answers.map(a => [a.value, a.leads, a.qualified, a.qualifiedShare, a.notFit]), [['No', 7, 0, 0, 1], ['Yes', 3, 2, 67, 0]]);
  assert.deepEqual(answerSummary([lead('new', 'Yes', 'Days')]), [], 'under 3 answers: left out');
});

test('leads by ad: grouped by campaign and ad, with qualified share; nothing when only one ad', async () => {
  const { adQuality } = await import('../src/leads.ts');
  const L = (ad: string, status: string, campaign = 'Forklift hiring') => ({ campaign, ad, status });
  const rows = adQuality([L('Photo', 'qualified'), L('Photo', 'new'), L('Photo', 'not_fit'), L('Video', 'qualified'), L('Video', 'contacted'), L('Photo', 'new', 'Nights'), L('', 'new')]);
  assert.deepEqual(rows.map(r => [r.campaign, r.ad, r.leads, r.reached, r.qualified, r.notFit, r.qualifiedShare]),
    [['Forklift hiring', 'Photo', 3, 1, 1, 1, 33], ['Forklift hiring', 'Video', 2, 2, 1, 0, 50], ['Nights', 'Photo', 1, 0, 0, 0, 0]]);
  assert.deepEqual(adQuality([L('Photo', 'new'), L('Photo', 'qualified')]), []);
});

test('weekly cost per lead: Meta spend per week beside tracked leads that week; last 8 weeks', async () => {
  const { weeklyCost } = await import('../src/leads.ts');
  const weeks = Array.from({ length: 10 }, (_, i) => ({ weekEnding: new Date(Date.UTC(2026, 9, 4) + i * 7 * 86400_000).toISOString().slice(0, 10), spend: 100 + i * 10 }));
  const out = weeklyCost(weeks, [{ day: '2026-12-06', status: 'qualified' }, { day: '2026-12-01', status: 'new' }, { day: '2026-11-30', status: 'new' }, { day: '2026-11-29', status: 'qualified' }]);
  assert.equal(out.length, 8);
  assert.deepEqual(out.at(-1), { weekStart: '2026-11-30', weekEnding: '2026-12-06', spend: 190, leads: 3, qualified: 1, won: 0, costPerLead: 63.33, costPerQualified: 190, costPerWin: null });
  assert.deepEqual([out.at(-2)!.weekEnding, out.at(-2)!.leads, out.at(-2)!.costPerQualified], ['2026-11-29', 1, 180]);
  assert.equal(out[0].costPerLead, null);
});
