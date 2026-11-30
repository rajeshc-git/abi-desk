import { DateTime } from 'luxon';

export interface BusinessDayWindow {
  weekday: number; // 0 = Sunday, 6 = Saturday (matching JS Date/Luxon)
  startMinute: number; // minutes from midnight (0..1439)
  endMinute: number; // minutes from midnight (0..1439)
}

export interface HolidayDefinition {
  date: Date | string;
  recursAnnually: boolean;
}

export interface BusinessHoursDefinition {
  timezone: string;
  isAlwaysOpen: boolean;
  days: BusinessDayWindow[];
  holidays?: HolidayDefinition[];
}

export class SlaCalculator {
  /**
   * Calculates the deadline (`dueAt`) and warning threshold (`warnAt`) for an SLA target.
   *
   * @param startedAt Starting timestamp
   * @param targetMinutes Target duration in business minutes (or calendar minutes if 24x7)
   * @param warningThreshold Fraction (e.g. 0.75 = 75% elapsed)
   * @param businessHours Working hours definition (or null/alwaysOpen for 24x7 calendar time)
   */
  static calculateDeadlines(
    startedAt: Date,
    targetMinutes: number,
    warningThreshold = 0.75,
    businessHours?: BusinessHoursDefinition | null,
  ): { dueAt: Date; warnAt: Date } {
    if (
      !businessHours ||
      businessHours.isAlwaysOpen ||
      !businessHours.days ||
      businessHours.days.length === 0
    ) {
      // 24x7 Calendar time
      const startMs = startedAt.getTime();
      const dueMs = startMs + targetMinutes * 60 * 1000;
      const warnOffsetMs = targetMinutes * (1 - warningThreshold) * 60 * 1000;
      const warnMs = dueMs - warnOffsetMs;

      return {
        dueAt: new Date(dueMs),
        warnAt: new Date(warnMs),
      };
    }

    const rawZone = businessHours.timezone || 'UTC';
    const zone = DateTime.local().setZone(rawZone).isValid ? rawZone : 'UTC';
    const dueAt = this.addBusinessMinutes(startedAt, targetMinutes, businessHours, zone);

    const warnMinutes = Math.max(1, Math.round(targetMinutes * warningThreshold));
    const warnAt = this.addBusinessMinutes(startedAt, warnMinutes, businessHours, zone);

    return { dueAt, warnAt };
  }

  /**
   * Advances a starting date by N business minutes according to weekly shifts & holidays.
   */
  static addBusinessMinutes(
    startDate: Date,
    minutesToAdd: number,
    businessHours: BusinessHoursDefinition,
    timezone: string,
  ): Date {
    if (minutesToAdd <= 0) return startDate;

    let remainingMinutes = minutesToAdd;
    let current = DateTime.fromJSDate(startDate, { zone: timezone });

    // Ensure sorted shifts by weekday and startMinute
    const shiftsByDay = new Map<number, BusinessDayWindow[]>();
    for (const shift of businessHours.days) {
      const list = shiftsByDay.get(shift.weekday) ?? [];
      list.push(shift);
      list.sort((a, b) => a.startMinute - b.startMinute);
      shiftsByDay.set(shift.weekday, list);
    }

    // Safety limit of 365 days forward to avoid infinite loops
    let daysIterated = 0;
    while (remainingMinutes > 0 && daysIterated < 365) {
      const weekday = current.weekday % 7; // Luxon: 1=Mon..7=Sun -> 0=Sun..6=Sat
      const isHoliday = this.isHolidayDate(current, businessHours.holidays);

      if (!isHoliday && shiftsByDay.has(weekday)) {
        const shifts = shiftsByDay.get(weekday)!;
        const currentMinuteOfDay = current.hour * 60 + current.minute + current.second / 60;

        for (const shift of shifts) {
          if (currentMinuteOfDay < shift.endMinute) {
            const shiftStartMinute = Math.max(shift.startMinute, currentMinuteOfDay);
            const availableMinutesInShift = shift.endMinute - shiftStartMinute;

            if (remainingMinutes <= availableMinutesInShift) {
              const finalMinute = shiftStartMinute + remainingMinutes;
              const hour = Math.floor(finalMinute / 60);
              const minute = Math.floor(finalMinute % 60);
              const second = Math.round((finalMinute % 1) * 60);

              return current.set({ hour, minute, second, millisecond: 0 }).toJSDate();
            } else {
              remainingMinutes -= availableMinutesInShift;
              // Advance to end of this shift
              current = current.set({
                hour: Math.floor(shift.endMinute / 60),
                minute: shift.endMinute % 60,
                second: 0,
                millisecond: 0,
              });
            }
          }
        }
      }

      // Advance to start of next day (midnight)
      current = current.plus({ days: 1 }).startOf('day');
      daysIterated++;
    }

    // Fallback if loop finishes
    return current.toJSDate();
  }

  /**
   * Calculates elapsed business minutes between two timestamps using configured
   * BusinessHours (or 24x7 calendar minutes if none / isAlwaysOpen).
   */
  static calculateBusinessMinutesBetween(
    startDate: Date,
    endDate: Date,
    businessHours?: BusinessHoursDefinition | null,
  ): number {
    if (endDate.getTime() <= startDate.getTime()) return 0;

    if (
      !businessHours ||
      businessHours.isAlwaysOpen ||
      !businessHours.days ||
      businessHours.days.length === 0
    ) {
      return (endDate.getTime() - startDate.getTime()) / 60_000;
    }

    const rawZone = businessHours.timezone || 'UTC';
    const zone = DateTime.local().setZone(rawZone).isValid ? rawZone : 'UTC';
    const startDt = DateTime.fromJSDate(startDate, { zone });
    const endDt = DateTime.fromJSDate(endDate, { zone });

    const shiftsByDay = new Map<number, BusinessDayWindow[]>();
    for (const shift of businessHours.days) {
      const list = shiftsByDay.get(shift.weekday) ?? [];
      list.push(shift);
      list.sort((a, b) => a.startMinute - b.startMinute);
      shiftsByDay.set(shift.weekday, list);
    }

    let totalMinutes = 0;
    let cursorDay = startDt.startOf('day');
    const lastDay = endDt.startOf('day');

    // Safety cap of 3650 days (~10 years) to prevent runaway loops on bad dates
    let daysIterated = 0;
    while (cursorDay <= lastDay && daysIterated < 3650) {
      const weekday = cursorDay.weekday % 7;
      if (!this.isHolidayDate(cursorDay, businessHours.holidays) && shiftsByDay.has(weekday)) {
        const shifts = shiftsByDay.get(weekday)!;
        const dayStartBound = cursorDay.hasSame(startDt, 'day')
          ? startDt.hour * 60 + startDt.minute + startDt.second / 60 + startDt.millisecond / 60_000
          : 0;
        const dayEndBound = cursorDay.hasSame(endDt, 'day')
          ? endDt.hour * 60 + endDt.minute + endDt.second / 60 + endDt.millisecond / 60_000
          : 1440;

        for (const shift of shifts) {
          const overlapStart = Math.max(shift.startMinute, dayStartBound);
          const overlapEnd = Math.min(shift.endMinute, dayEndBound);
          if (overlapEnd > overlapStart) {
            totalMinutes += overlapEnd - overlapStart;
          }
        }
      }

      cursorDay = cursorDay.plus({ days: 1 });
      daysIterated++;
    }

    return totalMinutes;
  }

  /**
   * Calculates active business working minutes between `createdAt` and `endAt`,
   * deducting all durations spent in paused/excluded statuses (e.g. ON_HOLD,
   * PENDING_CUSTOMER, AWAITING_CUSTOMER_CONFIRMATION, RESOLVED, CLOSED).
   */
  static calculateActiveBusinessMinutes(params: {
    createdAt: Date;
    endAt: Date;
    statusEvents: Array<{ fromValue?: string | null; toValue?: string | null; createdAt: Date }>;
    excludedStatuses?: Set<string>;
    businessHours?: BusinessHoursDefinition | null;
  }): number {
    const { createdAt, endAt, statusEvents, businessHours } = params;
    if (endAt.getTime() <= createdAt.getTime()) return 0;

    const excluded =
      params.excludedStatuses ??
      new Set([
        'ON_HOLD',
        'PENDING_CUSTOMER',
        'AWAITING_CUSTOMER_CONFIRMATION',
        'RESOLVED',
        'CLOSED',
        'CANCELLED',
      ]);

    const sortedEvents = [...statusEvents]
      .filter((e) => e.createdAt >= createdAt && e.createdAt <= endAt && e.toValue)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    let totalActiveMinutes = 0;
    let currentStatus = sortedEvents[0]?.fromValue || 'NEW';
    let segmentStart: Date | null = excluded.has(currentStatus) ? null : createdAt;

    for (const ev of sortedEvents) {
      const nextStatus = ev.toValue!;
      const isNextExcluded = excluded.has(nextStatus);

      if (!isNextExcluded && segmentStart === null) {
        // Resuming from paused/resolved state
        segmentStart = ev.createdAt;
      } else if (isNextExcluded && segmentStart !== null) {
        // Entering paused/resolved state: accumulate active segment up to this transition
        totalActiveMinutes += this.calculateBusinessMinutesBetween(
          segmentStart,
          ev.createdAt,
          businessHours,
        );
        segmentStart = null;
      }

      currentStatus = nextStatus;
    }

    if (segmentStart !== null) {
      totalActiveMinutes += this.calculateBusinessMinutesBetween(segmentStart, endAt, businessHours);
    }

    return totalActiveMinutes;
  }

  /**
   * Checks if the current day matches a holiday in the business hours definition.
   */
  private static isHolidayDate(date: DateTime, holidays?: HolidayDefinition[]): boolean {
    if (!holidays || holidays.length === 0) return false;

    for (const h of holidays) {
      const hDate =
        typeof h.date === 'string' ? DateTime.fromISO(h.date) : DateTime.fromJSDate(h.date);
      if (h.recursAnnually) {
        if (hDate.month === date.month && hDate.day === date.day) {
          return true;
        }
      } else {
        if (hDate.hasSame(date, 'day')) {
          return true;
        }
      }
    }

    return false;
  }
}
