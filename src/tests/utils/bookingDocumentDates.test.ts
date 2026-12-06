import { describe, expect, it } from "vitest";
import { formatBookingDocumentDate } from "../../utils/bookingEmailDates";

describe("formatBookingDocumentDate", () => {
  const brusselsMidnight = new Date("2026-12-01T23:00:00.000Z"); // 2 Dec 00:00 Brussels

  it("formats in the booking's zone, date only", () => {
    expect(formatBookingDocumentDate(brusselsMidnight, "Europe/Brussels")).toBe("02/12/2026");
    expect(formatBookingDocumentDate(brusselsMidnight, "Europe/Brussels", "iso")).toBe("2026-12-02");
  });

  it("falls back to Europe/Brussels for a missing or invalid zone", () => {
    expect(formatBookingDocumentDate(brusselsMidnight, undefined)).toBe("02/12/2026");
    expect(formatBookingDocumentDate(brusselsMidnight, "Not/AZone")).toBe("02/12/2026");
  });

  it("keeps the calendar day of a date-only (UTC midnight) value", () => {
    expect(formatBookingDocumentDate(new Date("2026-12-02T00:00:00.000Z"), "America/New_York")).toBe("02/12/2026");
  });

  it("returns undefined for empty or invalid input", () => {
    expect(formatBookingDocumentDate(undefined, "Europe/Brussels")).toBeUndefined();
    expect(formatBookingDocumentDate("nope", "Europe/Brussels")).toBeUndefined();
  });
});
