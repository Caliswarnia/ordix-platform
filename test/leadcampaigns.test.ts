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
