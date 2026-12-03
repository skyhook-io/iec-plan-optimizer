import type {
  UsageRecord,
  ParsedUsageData,
  ElectricityPlan,
  PlanResult,
  DayOfWeek,
} from '@/types';
import { electricityPlans, IEC_BASE_RATE, VAT_RATE } from '@/data/plans';

const hebrewCalendar = new Intl.DateTimeFormat('en-u-ca-hebrew', { month: 'long', day: 'numeric' });
const holidayDates = new Set([
  '29 Elul', '1 Tishri', '2 Tishri', '9 Tishri', '10 Tishri',
  '14 Tishri', '15 Tishri', '21 Tishri', '22 Tishri',
  '14 Nisan', '15 Nisan', '20 Nisan', '21 Nisan', '5 Sivan', '6 Sivan',
]);

function getExcludedDates(records: UsageRecord[]): Set<number> {
  const dates = new Set(records.map((record) => record.date.getTime()));
  const candidateDates = new Set(dates);
  for (const date of dates) {
    const previous = new Date(date);
    previous.setDate(previous.getDate() - 1);
    candidateDates.add(previous.getTime());
  }
  return new Set(Array.from(candidateDates).filter((date) => {
    const parts = hebrewCalendar.formatToParts(date);
    const day = parts.find((part) => part.type === 'day')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    return holidayDates.has(`${day} ${month}`);
  }));
}

function getDiscountForRecord(
  record: UsageRecord,
  plan: ElectricityPlan,
  excludedDates: Set<number>
): number {
  const hour = Number.parseInt(record.time, 10);
  const day = record.date.getDay() as DayOfWeek;
  if (!plan.excludesHolidays) return getWindowDiscount(plan, hour, day);
  const date = record.date.getTime();
  return getWindowDiscount(plan, hour, day, (afterMidnight) => {
    if (excludedDates.has(date)) return false;
    if (!afterMidnight) return true;
    const startDate = new Date(date);
    startDate.setDate(startDate.getDate() - 1);
    return !excludedDates.has(startDate.getTime());
  });
}

function getWindowDiscount(
  plan: ElectricityPlan, hour: number, day: DayOfWeek,
  isEligible = (_afterMidnight: boolean) => true
): number {
  for (const window of plan.discountWindows) {
    const overnight = window.startHour > window.endHour;
    const afterMidnight = overnight && hour < window.endHour;
    const startDay = afterMidnight ? ((day + 6) % 7) as DayOfWeek : day;
    if (window.days.includes(startDay) &&
      (!window.excludeOutsideDays || window.days.includes(day)) &&
      (afterMidnight || (hour >= window.startHour && (overnight || hour < window.endHour))) &&
      isEligible(afterMidnight)) {
      return window.discount;
    }
  }
  return plan.defaultDiscount;
}

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}`;
}

interface UsageBreakdown {
  discountedKwh: number;
  discountedSavings: number;
  regularKwh: number;
  totalKwh: number;
  monthlySavings?: Map<string, number>;
}

/**
 * Get discount for a bill amount based on tiered structure
 * Exported for use in NoSmartMeterCalculator
 */
export function getDiscountForBillAmount(
  billAmount: number,
  tiers: NonNullable<ElectricityPlan['billBasedTiers']>
): number {
  for (const tier of tiers) {
    if (billAmount <= tier.maxBill) {
      return tier.discount;
    }
  }
  // Fallback to last tier if no match (shouldn't happen with Infinity)
  return tiers[tiers.length - 1]?.discount ?? 0;
}

/**
 * Calculate usage breakdown for plans with bill-based tiered discounts
 * Groups records by month, calculates monthly bill, applies appropriate tier discount
 */
function calculateBillBasedBreakdown(
  records: UsageRecord[],
  plan: ElectricityPlan
): UsageBreakdown {
  if (!plan.billBasedTiers || plan.billBasedTiers.length === 0) {
    return { discountedKwh: 0, discountedSavings: 0, regularKwh: 0, totalKwh: 0 };
  }

  // Group records by month (year-month key)
  const monthlyUsage: Map<string, UsageRecord[]> = new Map();
  for (const record of records) {
    const key = monthKey(record.date);
    const existing = monthlyUsage.get(key) || [];
    existing.push(record);
    monthlyUsage.set(key, existing);
  }

  let totalDiscountedKwh = 0;
  let totalDiscountedSavings = 0;
  let totalKwh = 0;

  // Calculate savings for each month
  for (const [, monthRecords] of monthlyUsage) {
    let monthKwh = 0;
    let firstDay = 31;
    let lastDay = 1;
    for (const record of monthRecords) {
      monthKwh += record.kwhUsage;
      const day = record.date.getDate();
      firstDay = Math.min(firstDay, day);
      lastDay = Math.max(lastDay, day);
    }
    const date = monthRecords[0].date;
    const daysInMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    const monthBill = monthKwh * IEC_BASE_RATE;
    totalKwh += monthKwh;

    // Estimate the tier from a full month when the imported statement is partial.
    const estimatedMonthBill = monthBill * (1 + VAT_RATE) * daysInMonth / (lastDay - firstDay + 1);
    const discount = getDiscountForBillAmount(estimatedMonthBill, plan.billBasedTiers);

    if (discount > 0) {
      totalDiscountedKwh += monthKwh;
      totalDiscountedSavings += monthBill * discount;
    }
  }

  return {
    discountedKwh: totalDiscountedKwh,
    discountedSavings: totalDiscountedSavings,
    regularKwh: 0, // All usage gets the tiered discount
    totalKwh,
  };
}

function calculateUsageBreakdown(
  records: UsageRecord[],
  plan: ElectricityPlan,
  excludedDates = new Set<number>()
): UsageBreakdown {
  // Use bill-based calculation if plan has tiered discounts
  if (plan.billBasedTiers && plan.billBasedTiers.length > 0) {
    return calculateBillBasedBreakdown(records, plan);
  }

  let discountedKwh = 0;
  let discountedSavings = 0;
  let regularKwh = 0;
  const monthlySavings = plan.maxMonthlySavings ? new Map<string, number>() : undefined;

  for (const record of records) {
    const discount = getDiscountForRecord(record, plan, excludedDates);
    const cost = record.kwhUsage * IEC_BASE_RATE;

    if (discount > 0) {
      discountedKwh += record.kwhUsage;
      const saving = cost * discount;
      discountedSavings += saving;
      if (monthlySavings) {
        const key = monthKey(record.date);
        monthlySavings.set(key, (monthlySavings.get(key) ?? 0) + saving);
      }
    } else {
      regularKwh += record.kwhUsage;
    }
  }

  return {
    discountedKwh,
    discountedSavings,
    regularKwh,
    totalKwh: discountedKwh + regularKwh,
    monthlySavings,
  };
}

function calculatePlanResult(
  plan: ElectricityPlan,
  records: UsageRecord[],
  totalKwh: number,
  numMonths: number,
  excludedDates: Set<number>
): PlanResult {
  const breakdown = calculateUsageBreakdown(records, plan, excludedDates);
  const vatMultiplier = 1 + VAT_RATE;
  const baselineCost = totalKwh * IEC_BASE_RATE * vatMultiplier;
  const grossBenefit = breakdown.discountedSavings * vatMultiplier;
  const cap = plan.maxMonthlySavings;
  const benefit = cap === undefined || !breakdown.monthlySavings
    ? grossBenefit
    : Array.from(breakdown.monthlySavings.values()).reduce(
        (total, month) => total + Math.min(month * vatMultiplier, cap), 0);
  const fees = (plan.monthlyFee ?? 0) * numMonths;
  const savings = benefit - fees;
  const savingsCapped = benefit < grossBenefit - 1e-8;
  const uncappedSavings = savingsCapped ? grossBenefit - fees : undefined;
  const discountedCost = baselineCost + fees - (plan.creditOnly ? 0 : benefit);
  const savingsPercent = baselineCost > 0 ? (savings / baselineCost) * 100 : 0;

  return {
    plan,
    totalUsageKwh: totalKwh,
    baselineCost,
    discountedCost,
    savings,
    savingsPercent,
    savingsCapped,
    uncappedSavings,
    supplierFees: fees,
    breakdown: {
      discountedUsageKwh: breakdown.discountedKwh,
      discountedCost: breakdown.discountedKwh * IEC_BASE_RATE * vatMultiplier - (plan.creditOnly ? 0 : benefit),
      discountedSavings: benefit,
      regularUsageKwh: breakdown.regularKwh,
      regularCost: breakdown.regularKwh * IEC_BASE_RATE * vatMultiplier,
    },
  };
}

function comparePlanResults(a: PlanResult, b: PlanResult): number {
  return Number(Boolean(a.plan.creditOnly)) - Number(Boolean(b.plan.creditOnly))
    || b.savings - a.savings;
}

export function calculateAllPlans(usageData: ParsedUsageData): PlanResult[] {
  const monthCount = new Set(usageData.records.map((record) => monthKey(record.date))).size;
  const excludedDates = getExcludedDates(usageData.records);
  const results = electricityPlans.map((plan) =>
    calculatePlanResult(plan, usageData.records, usageData.totalKwh, monthCount, excludedDates)
  );

  // Sort by savings (highest first)
  results.sort(comparePlanResults);

  return results;
}

// Extrapolate to annual savings based on the data period
export function extrapolateToAnnual(
  results: PlanResult[],
  startDate: Date,
  endDate: Date
): PlanResult[] {
  const coveredDays = Math.max(1, Math.round(
    (endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)
  ) + 1);

  const multiplier = 365 / coveredDays;

  return results.map((result) => {
    const annualFees = (result.plan.monthlyFee ?? 0) * 12;
    let extrapolatedSavings = (result.savings + result.supplierFees) * multiplier - annualFees;
    let savingsCapped = result.savingsCapped;
    let uncappedSavings = result.uncappedSavings === undefined
      ? undefined : (result.uncappedSavings + result.supplierFees) * multiplier - annualFees;

    // Re-apply annual cap after extrapolation (12 months)
    if (result.plan.maxMonthlySavings) {
      const maxAnnualSavings = result.plan.maxMonthlySavings * 12;
      const annualNetCap = maxAnnualSavings - annualFees;
      if (extrapolatedSavings > annualNetCap) {
        if (!savingsCapped) {
          uncappedSavings = extrapolatedSavings;
        }
        extrapolatedSavings = annualNetCap;
        savingsCapped = true;
      }
    }

    const extrapolatedBaselineCost = result.baselineCost * multiplier;

    return {
      ...result,
      totalUsageKwh: result.totalUsageKwh * multiplier,
      baselineCost: extrapolatedBaselineCost,
      discountedCost: result.plan.creditOnly
        ? extrapolatedBaselineCost + annualFees
        : extrapolatedBaselineCost - extrapolatedSavings,
      savings: extrapolatedSavings,
      savingsPercent: extrapolatedBaselineCost > 0 ? (extrapolatedSavings / extrapolatedBaselineCost) * 100 : 0,
      savingsCapped,
      uncappedSavings,
      supplierFees: annualFees,
      breakdown: {
        discountedUsageKwh: result.breakdown.discountedUsageKwh * multiplier,
        discountedCost: result.breakdown.discountedUsageKwh * IEC_BASE_RATE * (1 + VAT_RATE) * multiplier
          - (result.plan.creditOnly ? 0 : extrapolatedSavings + annualFees),
        discountedSavings: extrapolatedSavings + annualFees,
        regularUsageKwh: result.breakdown.regularUsageKwh * multiplier,
        regularCost: result.breakdown.regularCost * multiplier,
      },
    };
  }).sort(comparePlanResults);
}

// Get usage breakdown by time period for charts
export interface TimeBreakdown {
  discountedKwh: number;
  regularKwh: number;
  totalKwh: number;
  discountedPercent: number;
  regularPercent: number;
}

export function getUsageBreakdownForCharts(
  usageData: ParsedUsageData,
  plan?: ElectricityPlan
): TimeBreakdown {
  // If no plan specified, use the best time-of-use plan for breakdown
  const targetPlan = plan || electricityPlans.find((p) => p.requiresSmartMeter);

  if (!targetPlan) {
    return {
      discountedKwh: 0,
      regularKwh: usageData.totalKwh,
      totalKwh: usageData.totalKwh,
      discountedPercent: 0,
      regularPercent: 100,
    };
  }

  const excludedDates = targetPlan.excludesHolidays
    ? getExcludedDates(usageData.records) : undefined;
  const breakdown = calculateUsageBreakdown(usageData.records, targetPlan, excludedDates);

  return {
    discountedKwh: breakdown.discountedKwh,
    regularKwh: breakdown.regularKwh,
    totalKwh: breakdown.totalKwh,
    discountedPercent:
      breakdown.totalKwh > 0
        ? (breakdown.discountedKwh / breakdown.totalKwh) * 100
        : 0,
    regularPercent:
      breakdown.totalKwh > 0
        ? (breakdown.regularKwh / breakdown.totalKwh) * 100
        : 0,
  };
}

// Format currency in NIS
export function formatNIS(amount: number): string {
  return new Intl.NumberFormat('he-IL', {
    style: 'currency',
    currency: 'ILS',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

// Format percentage
export function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}

// Format kWh
export function formatKwh(value: number): string {
  return `${value.toFixed(0)} kWh`;
}

// Data point for hourly usage chart
export interface HourlyUsagePoint {
  time: string; // "00:00", "00:15", etc.
  hour: number;
  minute: number;
  avgKwh: number;
  discount: number; // Discount percentage for this time slot (for a specific plan)
}

/**
 * Calculate average usage for each 15-minute slot across all days
 * Returns 96 data points (24 hours * 4 slots per hour)
 */
export function getHourlyUsageProfile(
  usageData: ParsedUsageData,
  plan?: ElectricityPlan
): HourlyUsagePoint[] {
  // Group usage by time slot
  const slotTotals: Map<string, { total: number; count: number }> = new Map();

  for (const record of usageData.records) {
    const time = record.time;
    const existing = slotTotals.get(time) || { total: 0, count: 0 };
    existing.total += record.kwhUsage;
    existing.count += 1;
    slotTotals.set(time, existing);
  }

  // Generate all 96 time slots
  const result: HourlyUsagePoint[] = [];
  for (let hour = 0; hour < 24; hour++) {
    for (let minute = 0; minute < 60; minute += 15) {
      const time = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;
      const slotData = slotTotals.get(time);
      const avgKwh = slotData ? slotData.total / slotData.count : 0;

      // Monday is the chart's representative weekday, including Sunday night.
      const discount = plan ? getWindowDiscount(plan, hour, 1) : 0;

      result.push({
        time,
        hour,
        minute,
        avgKwh,
        discount,
      });
    }
  }

  return result;
}
