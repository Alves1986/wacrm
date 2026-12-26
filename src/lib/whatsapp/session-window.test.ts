import { describe, expect, it } from 'vitest';
import { getSessionWindow } from './session-window';

const now = new Date('2026-12-25T12:00:00Z');
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

describe('getSessionWindow', () => {
  it('QR account: window never applies, composer stays enabled', () => {
    expect(getSessionWindow('wa_akg', hoursAgo(72), now)).toEqual({
      applies: false,
      expired: false,
      hoursLeft: null,
      noCustomerMessages: false,
    });
    expect(getSessionWindow('wa_akg', null, now).expired).toBe(false);
  });

  it('Meta account: expired after 24h without customer message', () => {
    expect(getSessionWindow('meta', hoursAgo(25), now).expired).toBe(true);
    expect(getSessionWindow('meta', null, now)).toMatchObject({
      applies: true,
      expired: true,
      noCustomerMessages: true,
    });
  });

  it('Meta account: open inside 24h with hours left', () => {
    const w = getSessionWindow('meta', hoursAgo(2), now);
    expect(w.expired).toBe(false);
    expect(w.hoursLeft).toBeCloseTo(22);
  });

  it('unknown provider keeps the Meta rule (safe default)', () => {
    expect(getSessionWindow(undefined, hoursAgo(48), now).expired).toBe(true);
    expect(getSessionWindow(null, hoursAgo(1), now).expired).toBe(false);
  });
});
