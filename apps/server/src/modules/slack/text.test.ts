import { describe, expect, it } from "vitest";
import { mentionedUsers, slackToPlain } from "./text.ts";

describe("Slack markup → plain text (ADR-039)", () => {
  it("decodes entities, links, channels, specials and mentions", () => {
    const names = (id: string) => ({ U01MAYA: "Maya" } as Record<string, string>)[id];
    expect(slackToPlain("Hi <@U01MAYA>, see <https://status.acme.io/x|status page> &amp; <https://a.io> in <#C0123|support> <!here> 1 &lt; 2 &gt; 0", names))
      .toBe("Hi @Maya, see status page (https://status.acme.io/x) & https://a.io in #support @here 1 < 2 > 0");
    expect(slackToPlain("<@U0UNKNOWN> <mailto:a@b.co|a@b.co> <!subteam^S1|@oncall> <!subteam^S2>")).toBe("@U0UNKNOWN a@b.co @oncall @team");
    expect(slackToPlain("plain <not a token")).toBe("plain <not a token");
  });
  it("lists mentioned users once; stays linear on hostile input", () => {
    expect(mentionedUsers("<@U1AB> <@U1AB> <@W2CD|x>")).toEqual(["U1AB", "W2CD"]);
    const t = performance.now();
    slackToPlain("<".repeat(40_000) + "a".repeat(10_000));
    slackToPlain("<x|".repeat(13_000));
    expect(performance.now() - t).toBeLessThan(500);
  });
});
