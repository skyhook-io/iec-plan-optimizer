import assert from 'node:assert/strict';
import test from 'node:test';
import type { ParsedUsageData, UsageRecord } from '../src/types';
import { IEC_BASE_RATE, VAT_RATE } from '../src/data/plans';
import { calculateAllPlans, extrapolateToAnnual } from '../src/lib/calculator';

const grossRate = IEC_BASE_RATE * (1 + VAT_RATE);

function record(date: string, time: string, kwhUsage = 1): UsageRecord {
  return { date: new Date(`${date}T00:00:00`), time, kwhUsage };
}

function usage(records: UsageRecord[]): ParsedUsageData {
  return {
    customerName: '', address: '', meterCode: '', meterNumber: '', contractNumber: '',
    records, startDate: records[0].date, endDate: records[records.length - 1].date,
    totalKwh: records.reduce((sum, sample) => sum + sample.kwhUsage, 0),
  };
}

function planResult(id: string, records: UsageRecord[]) {
  const result = calculateAllPlans(usage(records)).find((plan) => plan.plan.id === id);
  assert.ok(result, id);
  return result;
}

function near(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-8, `Expected ${expected}, got ${actual}`);
}

test('weekday overnight discounts follow the start day through midnight', () => {
  const sundayMorning = record('2026-11-29', '02:00');
  const thursdayNight = record('2026-12-03', '23:00');
  const fridayMorning = record('2026-12-04', '06:45');
  const fridayAtEnd = record('2026-12-04', '07:00');
  const samples = [sundayMorning, thursdayNight, fridayMorning, fridayAtEnd];
  near(planResult('super-power-night-plus', samples).savings, 2 * grossRate * 0.21);
  near(planResult('cellcom-night', samples).savings, 3 * grossRate * 0.15);
  near(planResult('hot-night', samples).savings, 2 * grossRate * 0.20);
  near(planResult('bezeq-night', samples).savings, 2 * grossRate * 0.20);
  near(planResult('partner-night', samples).savings, grossRate * 0.20);
});

test('Bezeq skips an eve and holiday, while normal weekdays retain the discount', () => {
  const samples = [
    record('2026-04-01', '12:00'), // Erev Pesach
    record('2026-04-02', '12:00'), // Pesach
    record('2026-04-09', '12:00'),
  ];
  near(planResult('bezeq-day', samples).savings, grossRate * 0.15);
});

test('Yellow caps each month, subtracts supplier fees, and keeps credit off the bill', () => {
  const samples = [record('2026-10-01', '12:00', 1000), record('2026-11-01', '12:00', 100)];
  const result = planResult('pazgas-yellow', samples);
  const credit = 50 + 100 * grossRate * 0.10;
  near(result.breakdown.discountedSavings, credit);
  near(result.savings, credit - 5.80);
  near(result.discountedCost, result.baselineCost + 5.80);
  assert.equal(result.savingsCapped, true);
  const [annual] = extrapolateToAnnual([result], samples[0].date, samples[1].date);
  near(annual.supplierFees, 34.80);
  near(annual.discountedCost, annual.baselineCost + 34.80);
  assert.ok(annual.savings <= 600 - 34.80);
});

test('Small Bill tiers use VAT-inclusive monthly energy charges', () => {
  const result = planResult('cellcom-variable', [
    record('2026-11-01', '12:00', 201 / grossRate),
    record('2026-11-30', '12:00', 0),
  ]);
  near(result.savings, 201 * 0.06);
});

test('verified day rates, weekday rate, and first-year flat rate affect estimates', () => {
  const morning = [record('2026-11-29', '07:45')];
  near(planResult('partner-day', morning).savings, 0);
  near(planResult('partner-fixed', morning).savings, grossRate * 0.05);
  near(planResult('cellcom-day', morning).savings, grossRate * 0.20);
  const weekend = [record('2026-12-04', '12:00')];
  near(planResult('cellcom-weekday', weekend).savings, 0);
});

test('a year spanning thirteen calendar months has twelve fees and at most twelve credits', () => {
  const samples = Array.from({ length: 365 }, (_, index) => ({
    date: new Date(2025, 11, 3 + index),
    time: '12:00',
    kwhUsage: 100,
  }));
  const result = planResult('pazgas-yellow', samples);
  const [annual] = extrapolateToAnnual([result], samples[0].date, samples[364].date);
  near(annual.supplierFees, 34.80);
  near(annual.savings, 600 - 34.80);
});

test('a short sample does not automatically get the lowest-bill tier', () => {
  const result = planResult('cellcom-variable', [
    record('2026-11-26', '12:00', 55 / grossRate),
    record('2026-11-30', '12:00', 0),
  ]);
  near(result.savings, 55 * 0.05);
});
