import { describe, expect, it } from "vitest";
import { getBusinessDate } from "@shared/businessDate";
import {
  LIVE_CAMERA_QUERY_OPTIONS,
  LIVE_CAMERA_REFRESH_MS,
  advanceTodayMode,
  dashboardDateHref,
  latestSuccessfulQueryAt,
  liveQueryState,
  responseMatchesBusinessDate,
  resolveDashboardDate,
} from "./dashboardLiveState";

describe("live dashboard date and connectivity state", () => {
  it("shares one-second read polling, background updates and reconnect recovery without immediate retry loops", () => {
    expect(LIVE_CAMERA_REFRESH_MS).toBe(1000);
    expect(LIVE_CAMERA_QUERY_OPTIONS).toEqual({
      refetchInterval: 1000,
      refetchIntervalInBackground: true,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      retry: false,
    });
  });

  it("keeps an unqualified dashboard on today even when today's data is absent", () => {
    expect(resolveDashboardDate(null, "2026-10-25")).toEqual({ date: "2026-10-25", explicit: false, mode: "today" });
    expect(resolveDashboardDate("2026-10-24", "2026-10-25")).toEqual({ date: "2026-10-24", explicit: true, mode: "history" });
  });

  it("rejects future and malformed URL dates without falling back to an older day", () => {
    expect(resolveDashboardDate("2026-10-26", "2026-10-25")).toEqual({ date: "2026-10-25", explicit: false, mode: "today" });
    expect(resolveDashboardDate("yesterday", "2026-10-25")).toEqual({ date: "2026-10-25", explicit: false, mode: "today" });
  });

  it("persists explicit history in the URL and removes it when returning to today", () => {
    expect(dashboardDateHref("/dashboard", "2026-10-24", "2026-10-25")).toBe("/dashboard?date=2026-10-24");
    expect(dashboardDateHref("/dashboard/handoff-review", "2026-10-25", "2026-10-25")).toBe("/dashboard/handoff-review");
  });

  it("advances across midnight only in today mode", () => {
    expect(advanceTodayMode({ selectedDate: "2026-10-24", today: "2026-10-25", explicit: false })).toBe("2026-10-25");
    expect(advanceTodayMode({ selectedDate: "2026-10-24", today: "2026-10-25", explicit: true })).toBe("2026-10-24");
  });

  it("rolls the open view over at midnight in Mazatlán, even from a link dated today", () => {
    const timeZone = "America/Mazatlan";
    const before = getBusinessDate(new Date("2026-12-19T06:59:59.999Z"), timeZone);
    const after = getBusinessDate(new Date("2026-12-19T07:00:00.000Z"), timeZone);
    expect([before, after]).toEqual(["2026-12-18", "2026-12-19"]);
    const live = resolveDashboardDate("2026-12-18", before);
    const history = resolveDashboardDate("2026-12-17", before);
    expect(live.mode).toBe("today");
    expect(advanceTodayMode({ selectedDate: live.date, today: after, explicit: live.explicit })).toBe(after);
    expect(advanceTodayMode({ selectedDate: history.date, today: after, explicit: history.explicit })).toBe("2026-12-17");
  });

  it("rejects a stale response from another business date", () => {
    expect(responseMatchesBusinessDate("2026-10-24", "2026-10-25")).toBe(false);
    expect(responseMatchesBusinessDate("2026-10-25", "2026-10-25")).toBe(true);
    expect(responseMatchesBusinessDate(null, "2026-10-25")).toBe(true);
  });

  it("shows recovery as live, cached errors as stale, and no-data errors as offline", () => {
    expect(liveQueryState({ isLoading: false, hasData: true, hasError: false })).toBe("live");
    expect(liveQueryState({ isLoading: false, hasData: true, hasError: true })).toBe("stale");
    expect(liveQueryState({ isLoading: false, hasData: false, hasError: true })).toBe("offline");
  });

  it("separates the last successful query time from the last received event time", () => {
    expect(latestSuccessfulQueryAt([null, 1700000000000, 1700000005000])).toBe(1700000005000);
    expect(latestSuccessfulQueryAt([null, undefined])).toBeNull();
  });
});
