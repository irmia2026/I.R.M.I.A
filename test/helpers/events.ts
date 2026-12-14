import type { AppEvent, AppEventType } from '../../src/log/types.ts';

export type EventOf<T extends AppEventType> = Extract<AppEvent, { type: T }>;

export function eventsOfType<T extends AppEventType>(
  events: readonly AppEvent[],
  type: T,
): Array<Extract<AppEvent, { type: T }>> {
  return events.filter((event): event is Extract<AppEvent, { type: T }> => event.type === type);
}

export function firstEventOfType<T extends AppEventType>(
  events: readonly AppEvent[],
  type: T,
): Extract<AppEvent, { type: T }> | undefined {
  return events.find((event): event is Extract<AppEvent, { type: T }> => event.type === type);
}
