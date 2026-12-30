import { describe, expect, it, vi } from "vite-plus/test";

import { CardFormat, resolveDateOrder, resolveHour12, resolveTimeZone } from "../src/format";

const t = Date.UTC(2026, 8, 26, 18, 5);
const base = { live: false, playing: false, speed: "month" as const, now: t };

describe("CardFormat.dateLine", () => {
  it("writes the English date line", () => {
    const line = new CardFormat("en", "UTC", false).dateLine(t, { ...base, live: true });
    expect(line.big).toBe("SEP 26, 2026");
    expect(line.sub).toBe("SAT · 18:05");
    expect(line.tag).toBe("LIVE");
    expect(line.tagIsLive).toBe(true);
    expect(line.monthKey).toBe(2026 * 12 + 8);
  });

  it("writes the German date line in German order, without the month's dot", () => {
    const line = new CardFormat("de", "UTC", undefined).dateLine(t, base);
    expect(line.big).toMatch(/^26\. SEPT? 2026$/);
    expect(line.sub).toBe("SA · 18:05");
  });

  it("writes the date the way the language does", () => {
    const big = (lang: string): string =>
      new CardFormat(lang, "UTC", undefined).dateLine(t, base).big;
    expect(big("en-GB")).toMatch(/^26 SEPT? 2026$/);
    expect(big("fi")).toBe("26.9.2026");
    expect(big("ja")).toBe("2026年9月26日");
    expect(big("zh-Hans")).toBe("2026年9月26日");
    expect(big("ko")).toBe("2026년 9월 26일");
  });

  it("leaves out the filler words that make the line too wide", () => {
    expect(new CardFormat("pt", "UTC", undefined).dateLine(t, base).big).toBe("26 SET 2026");
  });

  it("counts Gregorian years in every language, like the date input", () => {
    expect(new CardFormat("th", "UTC", undefined).dateLine(t, base).big).toMatch(/ 2026$/);
    expect(new CardFormat("th", "UTC", undefined).spokenDate(t)).toMatch(/2026/);
  });

  it("follows the date order fixed in the HA profile", () => {
    const big = (order: "DMY" | "MDY" | "YMD"): string =>
      new CardFormat("en", "UTC", false, order).dateLine(t, base).big;
    expect(big("DMY")).toBe("26 SEP 2026");
    expect(big("MDY")).toBe("SEP 26, 2026");
    expect(big("YMD")).toBe("2026 SEP 26");
  });

  it("writes a fixed order the language's way when it is the language's own", () => {
    const big = (lang: string, order: "DMY" | "YMD"): string =>
      new CardFormat(lang, "UTC", undefined, order).dateLine(t, base).big;
    expect(big("ja", "YMD")).toBe("2026年9月26日");
    // Swedish leads with the year in numbers only, so YMD is another order.
    expect(big("sv", "YMD")).toBe("2026 SEP 26");
    expect(big("de", "DMY")).toMatch(/^26\. SEPT? 2026$/);
  });

  it("takes only the order from the browser, never its words", () => {
    const RealFormat = Intl.DateTimeFormat;
    // No locale given means the browser's: here an American one.
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locale, options) {
      return new RealFormat(locale ?? "en-US", options);
    });
    const fmt = new CardFormat("de", "UTC", undefined, "system");
    vi.restoreAllMocks();
    expect(fmt.dateLine(t, base).big).toMatch(/^SEPT? 26 2026$/);
    expect(fmt.spokenDate(t)).toBe("26. September 2026");
  });

  it("writes the date out for screen readers", () => {
    expect(new CardFormat("en", "UTC", false).spokenDate(t)).toBe("September 26, 2026");
    expect(new CardFormat("de", "UTC", false).spokenDate(t)).toBe("26. September 2026");
  });

  it("shows the playback speed while playing, and the offset from now when paused", () => {
    const fmt = new CardFormat("en", "UTC", false);
    expect(fmt.dateLine(t, { ...base, playing: true, speed: "year" }).tag).toBe("1 YEAR/S");
    const later = t + 91 * 86_400_000;
    expect(fmt.dateLine(later, base).tag).toBe("IN 3 MONTHS");
  });

  it("uses the user's time zone for the calendar date", () => {
    // 23:30 UTC is already the next day in Vienna.
    const late = Date.UTC(2026, 8, 26, 23, 30);
    expect(new CardFormat("en", "Europe/Vienna", false).isoDate(late)).toBe("2026-09-27");
    expect(new CardFormat("en", "UTC", false).isoDate(late)).toBe("2026-09-26");
  });
});

describe("CardFormat numbers", () => {
  it("formats AU with the locale's decimal separator", () => {
    expect(new CardFormat("en", "UTC", false).au(1.5)).toBe("1.50 AU");
    expect(new CardFormat("de", "UTC", false).au(1.5)).toBe("1,50 AE");
  });

  it("switches light time from minutes to hours past 90 minutes", () => {
    const fmt = new CardFormat("en", "UTC", false);
    expect(fmt.lightTime(5)).toBe("42 min");
    expect(fmt.lightTime(30)).toBe("4.2 h");
  });
});

describe("profile settings", () => {
  it("follows the server zone only when the profile asks for it", () => {
    const config = { time_zone: "Europe/Vienna" };
    expect(resolveTimeZone({ locale: { time_zone: "server" }, config })).toBe("Europe/Vienna");
    expect(resolveTimeZone({ locale: { time_zone: "local" }, config })).toBeUndefined();
    expect(resolveTimeZone(undefined)).toBeUndefined();
  });

  it("maps the 12/24-hour setting", () => {
    expect(resolveHour12({ locale: { time_format: "12" } })).toBe(true);
    expect(resolveHour12({ locale: { time_format: "24" } })).toBe(false);
    expect(resolveHour12({ locale: { time_format: "language" } })).toBeUndefined();
  });

  it("maps the date-format setting, defaulting to the language's order", () => {
    expect(resolveDateOrder({ locale: { date_format: "MDY" } })).toBe("MDY");
    expect(resolveDateOrder({ locale: { date_format: "system" } })).toBe("system");
    expect(resolveDateOrder({ locale: { date_format: "bogus" } })).toBe("language");
    expect(resolveDateOrder(undefined)).toBe("language");
  });
});
