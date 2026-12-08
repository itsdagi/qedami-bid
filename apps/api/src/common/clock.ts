import { Injectable } from '@nestjs/common';

/**
 * All code reads the time through a Clock so tests can freeze it and move it.
 * Never call `new Date()` or `Date.now()` in business logic.
 */
export abstract class Clock {
  abstract now(): Date;

  nowMs(): number {
    return this.now().getTime();
  }

  /** ISO-8601 UTC string, the format the API returns. */
  isoNow(): string {
    return this.now().toISOString();
  }

  plusSeconds(seconds: number, from: Date = this.now()): Date {
    return new Date(from.getTime() + seconds * 1000);
  }

  plusMinutes(minutes: number, from: Date = this.now()): Date {
    return this.plusSeconds(minutes * 60, from);
  }

  plusHours(hours: number, from: Date = this.now()): Date {
    return this.plusSeconds(hours * 3600, from);
  }

  plusDays(days: number, from: Date = this.now()): Date {
    return this.plusSeconds(days * 86400, from);
  }
}

@Injectable()
export class SystemClock extends Clock {
  now(): Date {
    return new Date();
  }
}

/** Test double: freeze time, then move it by hand. */
export class FixedClock extends Clock {
  constructor(private current: Date = new Date('2026-12-20T09:00:00.000Z')) {
    super();
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  set(date: Date | string): void {
    this.current = typeof date === 'string' ? new Date(date) : new Date(date.getTime());
  }

  advanceSeconds(seconds: number): void {
    this.current = new Date(this.current.getTime() + seconds * 1000);
  }

  advanceMinutes(minutes: number): void {
    this.advanceSeconds(minutes * 60);
  }

  advanceHours(hours: number): void {
    this.advanceSeconds(hours * 3600);
  }

  advanceDays(days: number): void {
    this.advanceSeconds(days * 86400);
  }
}

/** The platform's display timezone. Storage and the API stay in UTC. */
export const DISPLAY_TIME_ZONE = 'Africa/Addis_Ababa';
