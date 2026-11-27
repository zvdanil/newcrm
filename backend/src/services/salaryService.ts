import { sql } from 'kysely'
import { db } from '../db/index.js'
import { castAsDate, toDbDateStr } from './dateUtils.js'

function billingMonthOf(date: string): string {
  return date.slice(0, 7) + '-01'
}

function workingDaysInMonthFromDate(date: Date | string): number {
  const d = typeof date === 'string' ? new Date(date) : date
  const y = d.getFullYear()
  const m = d.getMonth() + 1
  const total = new Date(y, m, 0).getDate()
  let count = 0
  for (let dd = 1; dd <= total; dd++) {
    const dow = new Date(y, m - 1, dd).getDay()
    if (dow !== 0 && dow !== 6) count++
  }
  return count
}

function toLocalDateString(date: Date | string): string {
  return toDbDateStr(date)
}

/**
 * Acquires a transaction-scoped PostgreSQL advisory lock for a given key
 * to serialize concurrent salary recalculations on the same rate/month.
 */
async function acquireSalaryLock(trx: any, lockKey: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx)
}

/**
 * Computes the salary amount for one child given visit count and smart_per_child config.
 *
 * Ranges:
 *   0 visits                          → 0
 *   1 .. attendance_threshold-1       → starter_rate
 *   attendance_threshold .. base_lessons → threshold_rate (base rate)
 *   > base_lessons                    → threshold_rate + (N - base_lessons) * extra_lesson_price
 */
function calcSmartPerChildAmount(
  visits: number,
  config: { attendance_threshold: number; starter_rate: number; threshold_rate: number; base_lessons: number; extra_lesson_price: number }
): number {
  if (visits === 0) return 0
  if (visits < config.attendance_threshold) return config.starter_rate
  if (visits <= config.base_lessons) return config.threshold_rate
  return config.threshold_rate + (visits - config.base_lessons) * config.extra_lesson_price
}

/**
 * Recalculates "smart_per_child" ACCRUAL for a given rate+billing_month.
 *
 * Logic per child:
 *   Count attendance marks (present/special) for this activity in the billing month.
 *   Apply three-tier formula:
 *     0 visits          → 0
 *     1..(threshold-1)  → starter_rate
 *     threshold..base   → threshold_rate (base rate)
 *     >base             → threshold_rate + extras * extra_lesson_price
 *
 * Stores one combined ACCRUAL per rate per billing_month (upserts on change).
 * metadata_json contains breakdown per child for UI display.
 */
export async function recalcSmartPerChildBenefit(rateId: string, billingMonth: string): Promise<void> {
  const now = new Date().toISOString()

  await db.transaction().execute(async (trx) => {
    await acquireSalaryLock(trx, `smart_per_child:${rateId}:${billingMonth}`)

    const [rate, config] = await Promise.all([
      trx.selectFrom('staff_rates').selectAll().where('id', '=', rateId).executeTakeFirst(),
      trx.selectFrom('staff_smart_configs').selectAll().where('rate_id', '=', rateId).executeTakeFirst(),
    ])

    if (!rate || !config || !rate.activity_id) return

    const bDate = new Date(billingMonth)
    const bMonthStart = new Date(bDate.getFullYear(), bDate.getMonth(), 1)
    const bMonthEnd = new Date(bDate.getFullYear(), bDate.getMonth() + 1, 0, 23, 59, 59)

    if (
      (rate.valid_from && new Date(rate.valid_from) > bMonthEnd) ||
      (rate.valid_to && new Date(rate.valid_to) <= bMonthStart)
    ) {
      await trx.updateTable('salary_transactions')
        .set({ is_deleted: true, deleted_at: now })
        .where('staff_id', '=', rate.staff_id)
        .where('rate_id', '=', rateId)
        .where('billing_month', '=', castAsDate(billingMonth))
        .where('type', '=', 'ACCRUAL')
        .where('is_deleted', '=', false)
        .execute()
      return
    }

    const cfg = {
      attendance_threshold: Number(config.attendance_threshold),
      starter_rate:         Number(config.starter_rate),
      threshold_rate:       Number(config.threshold_rate),
      base_lessons:         Number(config.base_lessons),
      extra_lesson_price:   Number(config.extra_lesson_price),
      trial_lesson_price:   Number(config.trial_lesson_price),
    }

    // Calculate date range for the billing month
    const billingStart = billingMonth // 'YYYY-MM-01'
    const startDate = new Date(billingMonth)
    const endDate = new Date(startDate)
    endDate.setMonth(endDate.getMonth() + 1)
    const billingEnd = endDate.toISOString().slice(0, 10)

    // Fetch all present/special marks per child, split by trial (custom_amount set) vs regular
    const allMarks = await trx
      .selectFrom('attendance_logs as al')
      .innerJoin('children as c', 'c.id', 'al.child_id')
      .select(['al.child_id', 'c.full_name', 'al.custom_amount', 'al.date'])
      .where('al.activity_id', '=', rate.activity_id!)
      .where('al.date', '>=', castAsDate(billingStart))
      .where('al.date', '<', castAsDate(billingEnd))
      .where((eb) => eb.or([
        eb('al.status', '=', 'present'),
        eb.and([
          eb('al.status', '=', 'special'),
          sql<boolean>`(${eb.ref('al.custom_amount')} IS NULL OR ${eb.ref('al.custom_amount')}::numeric >= 0)`,
        ]),
      ]))
      .where((eb) => eb.or([
        eb('al.is_no_teacher_payroll', 'is', null),
        eb('al.is_no_teacher_payroll', '=', false),
      ]))
      .execute()

    // Group by child and date to ensure we count distinct visits (days attended)
    const byChild = new Map<string, { name: string; standardCount: number; customSum: number; customCount: number }>()
    const childDates = new Map<string, Map<string, { customAmount: string | null }>>()

    for (const m of allMarks) {
      if (!byChild.has(m.child_id)) {
        byChild.set(m.child_id, { name: m.full_name, standardCount: 0, customSum: 0, customCount: 0 })
      }
      
      if (!childDates.has(m.child_id)) {
        childDates.set(m.child_id, new Map())
      }
      const dates = childDates.get(m.child_id)!
      const dateKey = toLocalDateString(m.date)
      
      // If multiple marks on the same day, prioritize the one with custom_amount
      if (!dates.has(dateKey) || (m.custom_amount !== null && dates.get(dateKey)?.customAmount === null)) {
        dates.set(dateKey, { customAmount: m.custom_amount })
      }
    }

    // Now aggregate the distinct daily visits into the byChild map
    for (const [childId, dates] of childDates.entries()) {
      const entry = byChild.get(childId)!
      for (const visit of dates.values()) {
        if (visit.customAmount !== null) {
          const val = Number(visit.customAmount)
          entry.customSum += isNaN(val) ? 0 : val
          entry.customCount++
        } else {
          entry.standardCount++
        }
      }
    }

    type ChildMode = 'trial' | 'regular' | 'none'
    type ChildRange = 'none' | 'starter' | 'base' | 'extra'

    const children = Array.from(byChild.entries()).map(([child_id, { name, standardCount, customSum, customCount }]) => {
      let mode: ChildMode
      let amount: number
      let range: ChildRange = 'none'

      const totalVisits = standardCount + customCount

      if (customCount > 0) {
        // Any manual mark triggers trial mode for the whole child
        mode = 'trial'
        amount = totalVisits * cfg.trial_lesson_price
        range = totalVisits > 0 ? 'starter' : 'none'
      } else if (standardCount > 0) {
        // Only standard marks -> regular tiered formula
        mode = 'regular'
        amount = calcSmartPerChildAmount(standardCount, cfg)
        
        if (totalVisits === 0)                             range = 'none'
        else if (totalVisits < cfg.attendance_threshold)   range = 'starter'
        else if (totalVisits <= cfg.base_lessons)          range = 'base'
        else                                               range = 'extra'
      } else {
        mode = 'none'
        amount = 0
        range = 'none'
      }

      return { 
        child_id, 
        child_name: name, 
        standardCount, 
        customCount, 
        customSum, 
        mode, 
        range, 
        amount: Math.round(amount * 100) / 100 
      }
    })

    const totalGross = Math.round(children.reduce((s, c) => s + c.amount, 0) * 100) / 100

    const existingAccruals = await trx
      .selectFrom('salary_transactions')
      .select(['id', 'gross_amount', 'deduction_pct'])
      .where('staff_id',      '=', rate.staff_id)
      .where('rate_id',       '=', rateId)
      .where('billing_month', '=', castAsDate(billingMonth))
      .where('type',          '=', 'ACCRUAL')
      .where('is_deleted',    '=', false)
      .orderBy('created_at', 'desc')
      .execute()

    const childLines = children
      .filter(c => c.amount > 0)
      .map(c => {
        const total = c.standardCount + c.customCount
        let detail = ''
        if (c.customCount > 0) {
          detail = c.standardCount > 0 
            ? `${c.standardCount} ст. + ${c.customCount} спец.` 
            : `${c.customCount} спец.`
        } else {
          if (total < cfg.attendance_threshold) {
            detail = `відвід <= ${cfg.attendance_threshold} (ставка ${cfg.starter_rate})`
          } else {
            detail = `відвід >= ${cfg.attendance_threshold} (ставка ${cfg.threshold_rate})`
          }
        }
        return `${c.child_name}: ${detail} → ${c.amount.toFixed(2)} грн`
      })
      .join('; ')
    const noteStr = `Смарт за дитину. ${childLines}`

    const meta = {
      source:   'smart_per_child',
      children,
      total:    totalGross,
      config:   cfg,
    }

    if (totalGross <= 0) {
      if (existingAccruals.length > 0) {
        await trx.updateTable('salary_transactions')
          .set({ is_deleted: true, deleted_at: now })
          .where('id', 'in', existingAccruals.map(a => a.id))
          .execute()
      }
      return
    }

    if (existingAccruals.length === 0) {
      await trx.insertInto('salary_transactions').values({
        staff_id:         rate.staff_id,
        rate_id:          rateId,
        activity_id:      rate.activity_id,
        type:             'ACCRUAL',
        gross_amount:     totalGross,
        deduction_pct:    rate.deduction_pct,
        transaction_date: billingMonth,
        billing_month:    billingMonth,
        note:             noteStr,
        metadata_json:    meta,
      }).execute()
    } else {
      const primary = existingAccruals[0]
      const needsRecreate =
        existingAccruals.length > 1 ||
        Math.abs(Number(primary.gross_amount) - totalGross) > 0.001 ||
        Math.abs(Number(primary.deduction_pct) - Number(rate.deduction_pct)) > 0.001

      if (needsRecreate) {
        await trx.updateTable('salary_transactions')
          .set({ is_deleted: true, deleted_at: now })
          .where('id', 'in', existingAccruals.map(a => a.id))
          .execute()
        await trx.insertInto('salary_transactions').values({
          staff_id:         rate.staff_id,
          rate_id:          rateId,
          activity_id:      rate.activity_id,
          type:             'ACCRUAL',
          gross_amount:     totalGross,
          deduction_pct:    rate.deduction_pct,
          transaction_date: billingMonth,
          billing_month:    billingMonth,
          note:             noteStr,
          metadata_json:    meta,
        }).execute()
      } else {
        await trx.updateTable('salary_transactions')
          .set({ note: noteStr, metadata_json: meta })
          .where('id', '=', primary.id)
          .execute()
      }
    }
  })
}


/**
 * Retroactive recalculation when a rate is created backdated.
 * Finds all ACCRUALs for oldRateId in the retro period,
 * computes delta per billing_month, creates CORRECTION transactions.
 *
 * Supported source types: auto_per_lesson, auto_per_child, auto_fixed_monthly,
 * Retroactive recalculation when a manual rate is created backdated.
 * Directly recalculates gross_amount for all ACCRUALs attached to oldRateId
 * in the retro period that have quantity (e.g. hourly) or are based on monthly_by_day/revenue.
 * Manual accruals without quantity (fixed amounts) are skipped without modification.
 * Prevents duplicates by not creating CORRECTION records and directly updating ACCRUALs.
 */
export async function recalcRetroAccruals(
  staffId:      string,
  oldRateId:    string,
  newRateId:    string,
  newRateValue: number,
  fromDate:     Date | string,
  toDate?:      Date | string | null,
): Promise<{ updated: number }> {
  let q = db
    .selectFrom('salary_transactions')
    .select(['id', 'gross_amount', 'deduction_pct', 'billing_month', 'transaction_date', 'metadata_json', 'edit_note'])
    .where('staff_id',   '=', staffId)
    .where('rate_id',    '=', oldRateId)
    .where('type',       '=', 'ACCRUAL')
    .where('is_deleted', '=', false)
    .where('transaction_date', '>=', castAsDate(fromDate))

  if (toDate) {
    q = q.where('transaction_date', '<=', castAsDate(toDate))
  }

  const accruals = await q.execute()

  if (accruals.length === 0) return { updated: 0 }

  // Fetch new rate deduction_pct
  const newRate = await db
    .selectFrom('staff_rates')
    .select(['deduction_pct', 'value_mode'])
    .where('id', '=', newRateId)
    .executeTakeFirst()
  const deductionPct = newRate ? Number(newRate.deduction_pct) : 0

  let updatedCount = 0

  for (const accrual of accruals) {
    const meta      = accrual.metadata_json as Record<string, unknown> | null
    const source    = meta?.source as string | undefined
    const quantity  = typeof meta?.quantity === 'number' ? meta.quantity as number : null
    const revenue   = typeof meta?.revenue  === 'number' ? meta.revenue  as number : null

    let newAmount: number | null = null
    const updatedMeta: Record<string, unknown> = { ...(meta ?? {}) }

    if (revenue !== null) {
      // percent_of_revenue mode — reapply new % to the same revenue base
      newAmount = Math.round(revenue * newRateValue / 100 * 100) / 100
      updatedMeta.rate_pct = newRateValue
    } else if (source === 'manual_daily') {
      // monthly_by_day: recompute daily rate from new monthly rate
      const workingDays = typeof meta?.working_days === 'number' ? meta.working_days as number
        : workingDaysInMonthFromDate(accrual.transaction_date as Date | string)
      newAmount = Math.round(newRateValue / workingDays * 100) / 100
      updatedMeta.monthly_rate = newRateValue
      updatedMeta.daily_rate = newAmount
    } else if (quantity !== null && quantity > 0) {
      // fixed mode with quantity: per_lesson (qty=1), per_child (qty=N), hourly/manual
      newAmount = Math.round(quantity * newRateValue * 100) / 100
      updatedMeta.rate_value = newRateValue
    } else {
      // free-form manual without quantity — skip, preserve user-set amount
      continue
    }

    if (newAmount !== null) {
      const editNoteSuffix = `Ретроперерахунок за новою ставкою ${newRateValue} грн`
      const newEditNote = accrual.edit_note
        ? `${accrual.edit_note}; ${editNoteSuffix}`
        : editNoteSuffix

      await db.updateTable('salary_transactions')
        .set({
          gross_amount:  newAmount,
          deduction_pct: deductionPct,
          rate_id:       newRateId,
          metadata_json: updatedMeta,
          edit_note:     newEditNote,
        })
        .where('id', '=', accrual.id)
        .execute()

      updatedCount++
    }
  }

  // Soft-delete any previous legacy retro CORRECTION records for this staff & period to avoid duplicate ghost corrections
  await db.updateTable('salary_transactions')
    .set({ is_deleted: true, deleted_at: new Date().toISOString() })
    .where('staff_id', '=', staffId)
    .where('type', '=', 'CORRECTION')
    .where('is_deleted', '=', false)
    .where(sql`metadata_json->>'source'`, '=', 'retro_correction')
    .where('transaction_date', '>=', castAsDate(fromDate))
    .execute()

  return { updated: updatedCount }
}

/** Returns total child billing revenue for an activity on a specific date. */
async function revenueForActivityDate(activityId: string, dateObj: Date | string): Promise<number> {
  const result = await db
    .selectFrom('transactions')
    .select((eb) => eb.fn.sum<string>('amount').as('total'))
    .where('activity_id', '=', activityId)
    .where('transaction_date', '=', castAsDate(dateObj))
    .where('type', '=', 'ACCRUAL')
    .where('is_deleted', '=', false)
    .executeTakeFirst()

  return Math.round(Number(result?.total ?? 0) * 100) / 100
}

/** Returns total child billing revenue for an activity in a billing month. */
async function revenueForActivityMonth(activityId: string, billingStart: Date | string, executor: any = db): Promise<number> {
  const result = await executor
    .selectFrom('transactions')
    .select((eb: any) => eb.fn.sum('amount').as('total'))
    .where('activity_id', '=', activityId)
    .where('billing_month', '=', castAsDate(billingStart))
    .where('type', '=', 'ACCRUAL')
    .where('is_deleted', '=', false)
    .executeTakeFirst()
  return Math.round(Number(result?.total ?? 0) * 100) / 100
}

/**
 * Computes gross for a rate given attendance data.
 * Supports both value_mode: 'fixed' and 'percent_of_revenue'.
 */
async function computeGross(
  rate: { rate_type: string; value_mode: string; rate_value: string },
  activityId: string,
  dateObj: Date,
  presentCount: number,
  groupLessonCount: number = 1,
  specialCount: number = 0,
  specialChildren: string[] = [],
  orCount: number = 0
): Promise<{ gross: number; meta: Record<string, unknown> }> {
  const rv = Number(rate.rate_value)
  const specMeta = {
    ...(specialCount > 0 ? { special_count: specialCount } : {}),
    special_children: specialChildren,
  }
  const orMeta = orCount > 0 ? { or_count: orCount } : {}

  if (rate.value_mode === 'percent_of_revenue') {
    const revenue = await revenueForActivityDate(activityId, dateObj)
    const gross   = Math.round(revenue * rv / 100 * 100) / 100
    return { gross, meta: { source: `auto_${rate.rate_type}_pct`, quantity: presentCount, revenue, rate_pct: rv, ...specMeta, ...orMeta } }
  }

  if (rate.rate_type === 'per_lesson') {
    return { gross: rv, meta: { source: 'auto_per_lesson', quantity: 1, rate_value: rv, ...specMeta, ...orMeta } }
  }
  if (rate.rate_type === 'group_lesson') {
    return { gross: Math.round(rv * groupLessonCount * 100) / 100, meta: { source: 'auto_group_lesson', quantity: groupLessonCount, rate_value: rv, ...specMeta, ...orMeta } }
  }
  if (rate.rate_type === 'individual_per_child') {
    const gross = Math.round(rv * specialCount * 100) / 100
    return { gross, meta: { source: 'auto_individual_per_child', quantity: specialCount, rate_value: rv, ...specMeta, ...orMeta } }
  }

  // per_child — separate_billing excluded from count, but or_count stored for display
  const gross = Math.round(rv * presentCount * 100) / 100
  return { gross, meta: { source: 'auto_per_child', quantity: presentCount, rate_value: rv, ...specMeta, ...orMeta } }
}

/**
 * Recalculates staff salary accruals for a given activity+date after any attendance change.
 * Handles: per_lesson, per_child — both fixed and percent_of_revenue modes.
 */
export async function recalcStaffAccruals(activityId: string, date: string): Promise<void> {
  const dateObj = new Date(date)
  const now     = new Date().toISOString()

  // Check if a substitution exists for this activity+date.
  // If so, skip auto-accrual for the original teacher (sub's ACCRUAL already created at substitution save).
  const substitution = await db
    .selectFrom('substitutions as sub')
    .innerJoin('activity_schedules as s', 's.id', 'sub.schedule_id')
    .select(['sub.original_staff_id', 'sub.substitute_staff_id', 'sub.salary_tx_id'])
    .where('s.activity_id', '=', activityId)
    .where('sub.occurrence_date', '=', castAsDate(date))
    .executeTakeFirst()

  const blockedStaffId = substitution?.original_staff_id ?? null

  const allRates = await db
    .selectFrom('staff_rates')
    .where('activity_id', '=', activityId)
    .where('rate_category', '=', 'auto')
    .where((eb) => eb.or([
      eb('rate_type', '=', 'per_lesson'),
      eb('rate_type', '=', 'per_child'),
      eb('rate_type', '=', 'individual_per_child'),
      eb('rate_type', '=', 'group_lesson'),
    ]))
    .where('valid_from', '<=', castAsDate(date))
    .where((eb) => eb.or([
      eb('valid_to', 'is', null),
      eb('valid_to', '>=', castAsDate(date)),
    ]))
    .selectAll()
    .orderBy('valid_from', 'desc')
    .orderBy('created_at', 'desc')
    .execute()

  // One rate per (staff_id, rate_type) — picks the most recent valid one per combination.
  const ratesMap = new Map<string, typeof allRates[0]>()
  for (const r of allRates) {
    const key = `${r.staff_id}::${r.rate_type}`
    if (!ratesMap.has(key)) {
      ratesMap.set(key, r)
    }
  }
  const rates = Array.from(ratesMap.values())

  if (rates.length === 0) return

  const presentResult = await db
    .selectFrom('attendance_logs')
    .select((eb) => eb.fn.countAll<number>().as('cnt'))
    .where('activity_id', '=', activityId)
    .where('date', '=', castAsDate(date))
    .where((eb) => eb.or([
      eb('status', '=', 'present'),
      eb.and([
        eb('status', '=', 'special'),
        sql<boolean>`(${eb.ref('custom_amount')} IS NULL OR ${eb.ref('custom_amount')}::numeric >= 0)`,
      ]),
    ]))
    .where((eb) => eb.or([
      eb('is_individual_class', 'is', null),
      eb('is_individual_class', '=', false),
    ]))
    .where((eb) => eb.or([
      eb('is_no_teacher_payroll', 'is', null),
      eb('is_no_teacher_payroll', '=', false),
    ]))
    .executeTakeFirst()

  const presentCount = Number(presentResult?.cnt ?? 0)

  const specialChildren = await db
    .selectFrom('attendance_logs as al')
    .innerJoin('children as c', 'c.id', 'al.child_id')
    .select(['c.full_name'])
    .where('al.activity_id', '=', activityId)
    .where('al.date', '=', castAsDate(date))
    .where((eb) => eb.or([
      eb('al.status', '=', 'present'),
      eb('al.status', '=', 'separate_billing'),
      eb.and([
        eb('al.status', '=', 'special'),
        sql<boolean>`(${eb.ref('al.custom_amount')} IS NULL OR ${eb.ref('al.custom_amount')}::numeric >= 0)`,
      ]),
    ]))
    .where('al.is_individual_class', '=', true)
    .where((eb) => eb.or([
      eb('al.is_no_teacher_payroll', 'is', null),
      eb('al.is_no_teacher_payroll', '=', false),
    ]))
    .execute()

  const specialChildrenNames = specialChildren.map(c => c.full_name)
  const specialCount = specialChildrenNames.length

  // Count separate_billing marks separately — for display only (not counted in per_child salary)
  const orResult = await db
    .selectFrom('attendance_logs')
    .select((eb) => eb.fn.countAll<number>().as('cnt'))
    .where('activity_id', '=', activityId)
    .where('date', '=', castAsDate(date))
    .where('status', '=', 'separate_billing')
    .executeTakeFirst()

  const orCount = Number(orResult?.cnt ?? 0)

  const groupLogs = await db
    .selectFrom('group_lesson_logs')
    .select(['staff_id', 'status', 'lessons_count'])
    .where('activity_id', '=', activityId)
    .where('date', '=', castAsDate(date))
    .execute()

  const billing        = billingMonthOf(date)

  const existingAccruals = await db
    .selectFrom('salary_transactions as st')
    .innerJoin('staff_rates as sr', 'sr.id', 'st.rate_id')
    .select(['st.id', 'st.rate_id', 'st.gross_amount', 'st.deduction_pct'])
    .where('st.activity_id',      '=', activityId)
    .where('st.transaction_date', '=', castAsDate(date))
    .where('st.type',             '=', 'ACCRUAL')
    .where('st.is_deleted',       '=', false)
    .where('sr.rate_category',    '=', 'auto') // Только автоматические
    .execute()

  // Clean up any other "competing" AUTO accruals for this activity on this date
  // that are not part of the current active rates loop.
  for (const ext of existingAccruals) {
    if (!rates.some(r => r.id === ext.rate_id)) {
      await db.updateTable('salary_transactions')
        .set({ is_deleted: true, deleted_at: now })
        .where('id', '=', ext.id)
        .execute()
    }
  }

  for (const rate of rates) {
    // Skip auto-accrual for the teacher replaced by a substitution
    if (blockedStaffId && rate.staff_id === blockedStaffId) continue

    const matchingAccruals = existingAccruals.filter(a => a.rate_id === rate.id)
    const existing = matchingAccruals[0] ?? null

    const teacherGroupLog = groupLogs.find(g => g.staff_id === rate.staff_id) ?? groupLogs.find(g => g.staff_id === null)
    const groupConducted = teacherGroupLog?.status === 'conducted'
    const groupLessonCount = teacherGroupLog?.lessons_count ?? 1

    const { gross: newAmount, meta } = await computeGross(rate, activityId, dateObj, presentCount, groupLessonCount, specialCount, specialChildrenNames, orCount)
    let hasLesson = false
    if (rate.rate_type === 'group_lesson') {
      hasLesson = groupConducted || rate.value_mode === 'percent_of_revenue'
    } else if (rate.rate_type === 'individual_per_child') {
      hasLesson = specialCount > 0 || rate.value_mode === 'percent_of_revenue'
    } else {
      hasLesson = presentCount > 0 || rate.value_mode === 'percent_of_revenue'
    }

    if (!hasLesson || newAmount <= 0) {
      // No lesson or zero revenue → remove all existing accruals for this rate
      if (matchingAccruals.length > 0) {
        const ids = matchingAccruals.map(a => a.id)
        await db.updateTable('salary_transactions')
          .set({ is_deleted: true, deleted_at: now })
          .where('id', 'in', ids)
          .execute()
      }
      continue
    }

    if (matchingAccruals.length === 0) {
      await db.insertInto('salary_transactions').values({
        staff_id:         rate.staff_id,
        rate_id:          rate.id,
        activity_id:      activityId,
        type:             'ACCRUAL',
        gross_amount:     newAmount,
        deduction_pct:    rate.deduction_pct,
        transaction_date: date,
        billing_month:    billing,
        metadata_json:    meta,
      }).execute()
    } else {
      const needsRecreate = matchingAccruals.length > 1 ||
        Math.abs(Number(existing.gross_amount) - newAmount) > 0.001 ||
        Math.abs(Number(existing.deduction_pct) - Number(rate.deduction_pct)) > 0.001

      if (needsRecreate) {
        const ids = matchingAccruals.map(a => a.id)
        await db.updateTable('salary_transactions')
          .set({ is_deleted: true, deleted_at: now })
          .where('id', 'in', ids)
          .execute()
        await db.insertInto('salary_transactions').values({
          staff_id:         rate.staff_id,
          rate_id:          rate.id,
          activity_id:      activityId,
          type:             'ACCRUAL',
          gross_amount:     newAmount,
          deduction_pct:    rate.deduction_pct,
          transaction_date: date,
          billing_month:    billing,
          metadata_json:    meta,
        }).execute()
      } else {
        await db.updateTable('salary_transactions')
          .set({ metadata_json: meta })
          .where('id', '=', existing.id)
          .execute()
      }
    }
  }

  // Manage substitution ACCRUAL based on attendance (rate_id = null, not covered above)
  if (substitution?.salary_tx_id) {
    if (presentCount === 0) {
      // No children present — remove substitute's accrual
      await db.updateTable('salary_transactions')
        .set({ is_deleted: true, deleted_at: now })
        .where('id', '=', substitution.salary_tx_id)
        .where('is_deleted', '=', false)
        .execute()
    } else {
      // At least one child present — restore if it was auto-removed
      await db.updateTable('salary_transactions')
        .set({ is_deleted: false, deleted_at: null })
        .where('id', '=', substitution.salary_tx_id)
        .where('is_deleted', '=', true)
        .execute()
    }
  }

  // Also trigger recalculation for any "smart" rates associated with this activity
  // since they depend on monthly attendance totals.
  const smartRates = await db
    .selectFrom('staff_rates')
    .select('id')
    .where('activity_id', '=', activityId)
    .where('rate_type', '=', 'smart')
    .where('valid_from', '<=', castAsDate(date))
    .where((eb) => eb.or([
      eb('valid_to', 'is', null),
      eb('valid_to', '>=', castAsDate(date)),
    ]))
    .execute()

  await Promise.all(smartRates.map(async (sr) => {
    await recalcSmartPerChildBenefit(sr.id, billing)
    await recalcSmartStaffBenefit(sr.id, billing)
  }))
}

/**
 * Recalculates smart staff rate for a given rate+billing_month.
 * If total absences in month >= absence_threshold → CORRECTION to bring total to threshold_rate.
 * Otherwise removes any existing CORRECTION.
 */
export async function recalcSmartStaffBenefit(rateId: string, billingMonth: string): Promise<void> {
  const now = new Date().toISOString()

  await db.transaction().execute(async (trx) => {
    await acquireSalaryLock(trx, `smart_staff:${rateId}:${billingMonth}`)

    const [rate, config] = await Promise.all([
      trx.selectFrom('staff_rates').selectAll().where('id', '=', rateId).executeTakeFirst(),
      trx.selectFrom('staff_smart_configs').selectAll().where('rate_id', '=', rateId).executeTakeFirst(),
    ])

    if (!rate || !config || !rate.activity_id) return

    const bDate = new Date(billingMonth)
    const bMonthStart = new Date(bDate.getFullYear(), bDate.getMonth(), 1)
    const bMonthEnd = new Date(bDate.getFullYear(), bDate.getMonth() + 1, 0, 23, 59, 59)

    if (
      (rate.valid_from && new Date(rate.valid_from) > bMonthEnd) ||
      (rate.valid_to && new Date(rate.valid_to) <= bMonthStart)
    ) {
      await trx.updateTable('salary_transactions')
        .set({ is_deleted: true, deleted_at: now })
        .where('staff_id', '=', rate.staff_id)
        .where('rate_id', '=', rateId)
        .where('billing_month', '=', castAsDate(billingMonth))
        .where('type', '=', 'CORRECTION')
        .where('is_deleted', '=', false)
        .execute()
      return
    }

    const startDate = new Date(billingMonth)
    const endDate = new Date(startDate)
    endDate.setMonth(endDate.getMonth() + 1)
    const billingEnd = toLocalDateString(endDate)

    const absenceResult = await trx
      .selectFrom('attendance_logs')
      .select((eb) => eb.fn.countAll<number>().as('cnt'))
      .where('activity_id', '=', rate.activity_id)
      .where('date', '>=', castAsDate(billingMonth))
      .where('date', '<', castAsDate(billingEnd))
      .where('status', 'in', ['absent_excused', 'absent_excused_30', 'absent_unexcused'])
      .executeTakeFirst()

    const absences = Number(absenceResult?.cnt ?? 0)
    const baseAmount = Number(rate.rate_value) * config.base_lessons
    const thresholdRate = Number(config.threshold_rate)

    const existingAccrual = await trx
      .selectFrom('salary_transactions')
      .select('gross_amount')
      .where('staff_id', '=', rate.staff_id)
      .where('rate_id', '=', rateId)
      .where('billing_month', '=', castAsDate(billingMonth))
      .where('type', '=', 'ACCRUAL')
      .where('is_deleted', '=', false)
      .executeTakeFirst()

    const existingCorrections = await trx
      .selectFrom('salary_transactions')
      .select(['id', 'gross_amount', 'deduction_pct'])
      .where('staff_id', '=', rate.staff_id)
      .where('rate_id', '=', rateId)
      .where('billing_month', '=', castAsDate(billingMonth))
      .where('type', '=', 'CORRECTION')
      .where('is_deleted', '=', false)
      .orderBy('created_at', 'desc')
      .execute()

    if (absences >= config.absence_threshold) {
      const correction = Math.round((thresholdRate - baseAmount) * 100) / 100
      if (existingCorrections.length === 0) {
        if (!existingAccrual) return
        await trx.insertInto('salary_transactions').values({
          staff_id:         rate.staff_id,
          rate_id:          rateId,
          activity_id:      rate.activity_id,
          type:             'CORRECTION',
          gross_amount:     correction,
          deduction_pct:    rate.deduction_pct,
          transaction_date: billingMonth,
          billing_month:    billingMonth,
          note:             `Смарт коригування: пропусків ${absences} ≥ ${config.absence_threshold}`,
          metadata_json:    { source: 'smart_staff', absences, threshold: config.absence_threshold, threshold_rate: thresholdRate },
        }).execute()
      } else {
        const primary = existingCorrections[0]
        if (
          existingCorrections.length > 1 ||
          Math.abs(Number(primary.gross_amount) - correction) > 0.001 ||
          Math.abs(Number(primary.deduction_pct) - Number(rate.deduction_pct)) > 0.001
        ) {
          await trx.updateTable('salary_transactions')
            .set({ is_deleted: true, deleted_at: now })
            .where('id', 'in', existingCorrections.map(c => c.id))
            .execute()
          await trx.insertInto('salary_transactions').values({
            staff_id:         rate.staff_id,
            rate_id:          rateId,
            activity_id:      rate.activity_id,
            type:             'CORRECTION',
            gross_amount:     correction,
            deduction_pct:    rate.deduction_pct,
            transaction_date: billingMonth,
            billing_month:    billingMonth,
            note:             `Смарт коригування: пропусків ${absences} ≥ ${config.absence_threshold}`,
            metadata_json:    { source: 'smart_staff', absences, threshold: config.absence_threshold, threshold_rate: thresholdRate },
          }).execute()
        }
      }
    } else if (existingCorrections.length > 0) {
      await trx.updateTable('salary_transactions')
        .set({ is_deleted: true, deleted_at: now })
        .where('id', 'in', existingCorrections.map(c => c.id))
        .execute()
    }
  })
}

/**
 * Creates fixed_monthly ACCRUAL for all active staff_rates of type fixed_monthly
 * for the given billing month. Called by Cron on 1st of each month.
 */
export async function runFixedMonthlyAccruals(billingMonth: string): Promise<void> {
  const billingObj = new Date(billingMonth)

  const rates = await db
    .selectFrom('staff_rates')
    .where('rate_type', '=', 'fixed_monthly')
    .where('rate_category', '=', 'auto')
    .where('valid_from', '<=', castAsDate(billingMonth))
    .where((eb) => eb.or([
      eb('valid_to', 'is', null),
      eb('valid_to', '>=', castAsDate(billingMonth)),
    ]))
    .selectAll()
    .execute()

  for (const rate of rates) {
    await db.transaction().execute(async (trx) => {
      await acquireSalaryLock(trx, `fixed_monthly:${rate.id}:${billingMonth}`)

      const existing = await trx
        .selectFrom('salary_transactions')
        .select('id')
        .where('staff_id',    '=', rate.staff_id)
        .where('rate_id',     '=', rate.id)
        .where('billing_month', '=', castAsDate(billingMonth))
        .where('type',        '=', 'ACCRUAL')
        .where('is_deleted',  '=', false)
        .executeTakeFirst()

      if (existing) return

      const rv = Number(rate.rate_value)
      let gross = rv
      let meta: Record<string, unknown> = { source: 'auto_fixed_monthly', rate_value: rv }

      if (rate.value_mode === 'percent_of_revenue' && rate.activity_id) {
        const revenue = await revenueForActivityMonth(rate.activity_id, billingObj, trx)
        gross = Math.round(revenue * rv / 100 * 100) / 100
        meta  = { source: 'auto_fixed_monthly_pct', revenue, rate_pct: rv }
      }

      if (gross <= 0) return

      await trx.insertInto('salary_transactions').values({
        staff_id:         rate.staff_id,
        rate_id:          rate.id,
        activity_id:      rate.activity_id ?? null,
        type:             'ACCRUAL',
        gross_amount:     gross,
        deduction_pct:    rate.deduction_pct,
        transaction_date: billingMonth,
        billing_month:    billingMonth,
        metadata_json:    meta,
      }).execute()
    })
  }
}

/**
 * Creates smart staff ACCRUAL (B × base_lessons) on 1st of month for all active smart rates.
 */
export async function runSmartStaffAccruals(billingMonth: string): Promise<void> {
  const rates = await db
    .selectFrom('staff_rates as r')
    .innerJoin('staff_smart_configs as sc', 'sc.rate_id', 'r.id')
    .where('r.rate_type', '=', 'smart')
    .where('r.rate_category', '=', 'auto')
    .where('r.valid_from', '<=', castAsDate(billingMonth))
    .where((eb) => eb.or([
      eb('r.valid_to', 'is', null),
      eb('r.valid_to', '>=', castAsDate(billingMonth)),
    ]))
    .select(['r.id', 'r.staff_id', 'r.activity_id', 'r.rate_value', 'r.deduction_pct', 'sc.base_lessons'])
    .execute()

  for (const rate of rates) {
    await db.transaction().execute(async (trx) => {
      await acquireSalaryLock(trx, `smart_staff_accrual:${rate.id}:${billingMonth}`)

      const existing = await trx
        .selectFrom('salary_transactions')
        .select('id')
        .where('staff_id', '=', rate.staff_id)
        .where('rate_id', '=', rate.id)
        .where('billing_month', '=', castAsDate(billingMonth))
        .where('type', '=', 'ACCRUAL')
        .where('is_deleted', '=', false)
        .executeTakeFirst()

      if (!existing) {
        const baseAmount = Math.round(Number(rate.rate_value) * rate.base_lessons * 100) / 100

        await trx.insertInto('salary_transactions').values({
          staff_id:         rate.staff_id,
          rate_id:          rate.id,
          activity_id:      rate.activity_id ?? null,
          type:             'ACCRUAL',
          gross_amount:     baseAmount,
          deduction_pct:    rate.deduction_pct,
          transaction_date: billingMonth,
          billing_month:    billingMonth,
          metadata_json:    { source: 'auto_smart', base_rate: Number(rate.rate_value), base_lessons: rate.base_lessons },
        }).execute()
      }
    })
    
    // Always trigger recalculation of corrections and per-child benefits
    // to ensure the month is fully up-to-date.
    await recalcSmartStaffBenefit(rate.id, billingMonth)
    await recalcSmartPerChildBenefit(rate.id, billingMonth)
  }
}
/**
 * Принудительный перерасчет всех начислений сотрудника за период.
 * Используется при вводе ставки задним числом для создания пропущенных записей.
 */
export async function triggerRetroAccruals(staffId: string, activityId: string | null, fromDate: Date, toDate: Date) {
  // 1. Находим все уникальные даты, где есть активность (логи)
  let dates: Date[] = []

  const fromStr = toLocalDateString(fromDate)
  const toStr   = toLocalDateString(toDate)

  if (activityId) {
    const attendanceDates = await db
      .selectFrom('attendance_logs')
      .select('date')
      .distinct()
      .where('activity_id', '=', activityId)
      .where('date', '>=', new Date(fromStr))
      .where('date', '<=', new Date(toStr))
      .execute()

    const groupDates = await db
      .selectFrom('group_lesson_logs')
      .select('date')
      .distinct()
      .where('activity_id', '=', activityId)
      .where('date', '>=', new Date(fromStr))
      .where('date', '<=', new Date(toStr))
      .execute()

    const allDates = [...attendanceDates, ...groupDates].map(d => toLocalDateString(new Date(d.date)))
    dates = Array.from(new Set(allDates)).map(d => new Date(d))
  }

  // 2. Для каждой даты запускаем стандартный перерасчет
  for (const d of dates) {
    const dateStr = toLocalDateString(d)
    await recalcStaffAccruals(activityId!, dateStr)
  }

  // 3. Очищаем устаревшие записи retro_correction, чтобы избежать двойного учёта с пересчитанными ACCRUAL
  await db.updateTable('salary_transactions')
    .set({ is_deleted: true, deleted_at: new Date().toISOString() })
    .where('staff_id', '=', staffId)
    .where('type', '=', 'CORRECTION')
    .where('is_deleted', '=', false)
    .where(sql`metadata_json->>'source'`, '=', 'retro_correction')
    .where('transaction_date', '>=', castAsDate(fromStr))
    .where('transaction_date', '<=', castAsDate(toStr))
    .execute()
}

/**
 * Recalculates fixed_monthly ACCRUAL for a staff member in a billing month.
 * If deduction_pct or gross_amount has changed, recreation is triggered.
 */
export async function recalcFixedMonthlyAccruals(staffId: string, billingMonth: string): Promise<void> {
  const now = new Date().toISOString()
  const billingObj = new Date(billingMonth)

  const rates = await db
    .selectFrom('staff_rates')
    .where('staff_id', '=', staffId)
    .where('rate_type', '=', 'fixed_monthly')
    .where('rate_category', '=', 'auto')
    .where('valid_from', '<=', castAsDate(billingMonth))
    .where((eb) => eb.or([
      eb('valid_to', 'is', null),
      eb('valid_to', '>', castAsDate(billingMonth)),
    ]))
    .selectAll()
    .execute()

  for (const rate of rates) {
    await db.transaction().execute(async (trx) => {
      await acquireSalaryLock(trx, `fixed_monthly:${rate.id}:${billingMonth}`)

      const existingAccruals = await trx
        .selectFrom('salary_transactions')
        .select(['id', 'gross_amount', 'deduction_pct'])
        .where('staff_id',    '=', rate.staff_id)
        .where('rate_id',     '=', rate.id)
        .where('billing_month', '=', castAsDate(billingMonth))
        .where('type',        '=', 'ACCRUAL')
        .where('is_deleted',  '=', false)
        .orderBy('created_at', 'desc')
        .execute()

      const rv = Number(rate.rate_value)
      let gross = rv
      let meta: Record<string, unknown> = { source: 'auto_fixed_monthly', rate_value: rv }

      if (rate.value_mode === 'percent_of_revenue' && rate.activity_id) {
        const revenue = await revenueForActivityMonth(rate.activity_id, billingObj, trx)
        gross = Math.round(revenue * rv / 100 * 100) / 100
        meta  = { source: 'auto_fixed_monthly_pct', revenue, rate_pct: rv }
      }

      if (gross <= 0) {
        if (existingAccruals.length > 0) {
          await trx.updateTable('salary_transactions')
            .set({ is_deleted: true, deleted_at: now })
            .where('id', 'in', existingAccruals.map(a => a.id))
            .execute()
        }
        return
      }

      if (existingAccruals.length === 0) {
        await trx.insertInto('salary_transactions').values({
          staff_id:         rate.staff_id,
          rate_id:          rate.id,
          activity_id:      rate.activity_id ?? null,
          type:             'ACCRUAL',
          gross_amount:     gross,
          deduction_pct:    rate.deduction_pct,
          transaction_date: billingMonth,
          billing_month:    billingMonth,
          metadata_json:    meta,
        }).execute()
      } else {
        const primary = existingAccruals[0]
        if (
          existingAccruals.length > 1 ||
          Math.abs(Number(primary.gross_amount) - gross) > 0.001 ||
          Math.abs(Number(primary.deduction_pct) - Number(rate.deduction_pct)) > 0.001
        ) {
          await trx.updateTable('salary_transactions')
            .set({ is_deleted: true, deleted_at: now })
            .where('id', 'in', existingAccruals.map(a => a.id))
            .execute()
          await trx.insertInto('salary_transactions').values({
            staff_id:         rate.staff_id,
            rate_id:          rate.id,
            activity_id:      rate.activity_id ?? null,
            type:             'ACCRUAL',
            gross_amount:     gross,
            deduction_pct:    rate.deduction_pct,
            transaction_date: billingMonth,
            billing_month:    billingMonth,
            metadata_json:    meta,
          }).execute()
        }
      }
    })
  }
}
