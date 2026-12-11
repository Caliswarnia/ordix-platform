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
