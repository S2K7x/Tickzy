import { describe, expect, it } from "vitest";
import { joinsGroup, tsSeconds } from "./segment.ts";

/** ADR-042 time mode: same person ≤ 2 h, someone else ≤ 1 h, never after a team reply. */
describe("time-window grouping", () => {
  const H = 3600;
  it.each([
    ["no previous conversation", null, 0, false],
    ["same person after 1 h 59 m", { fromTeam: false, sameSender: true, atSeconds: 0 }, 2 * H - 60, true],
    ["same person at exactly 2 h", { fromTeam: false, sameSender: true, atSeconds: 0 }, 2 * H, true],
    ["same person after 2 h 1 s", { fromTeam: false, sameSender: true, atSeconds: 0 }, 2 * H + 1, false],
    ["someone else after 59 m", { fromTeam: false, sameSender: false, atSeconds: 0 }, H - 60, true],
    ["someone else after 1 h 1 s", { fromTeam: false, sameSender: false, atSeconds: 0 }, H + 1, false],
    ["the team replied (even 1 s ago)", { fromTeam: true, sameSender: false, atSeconds: 0 }, 1, false],
    ["out-of-order earlier message", { fromTeam: false, sameSender: false, atSeconds: 100 }, 50, true],
  ] as const)("%s", (_name, last, now, expected) => expect(joinsGroup(last, now)).toBe(expected));

  it("reads Slack timestamps", () => {
    expect(tsSeconds("1700000000.000100")).toBe(1700000000);
    expect(tsSeconds(undefined)).toBeNull();
    expect(tsSeconds("x")).toBeNull();
  });
});
