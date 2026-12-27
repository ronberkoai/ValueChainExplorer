import { describe, expect, it } from "vitest";
import { issues, mailText, span, type Brief, type Issue } from "./brief";

const issue = (from: string, to: string) => ({ from, to }) as Issue;

describe("the brief", () => {
  it("names its days", () => {
    expect(span("2026-12-19", "2026-12-26")).toBe("19 to 26 Dec");
    expect(span("2026-11-28", "2026-12-05")).toBe("28 Nov to 5 Dec");
    expect(span("2026-12-05", "2026-12-05")).toBe("5 Dec");
  });
  it("opens on the last whole one, with the one being built up next to it", () => {
    const b = { current: issue("2026-12-19", "2026-12-23"), issues: [issue("2026-12-12", "2026-12-19"), issue("2026-12-05", "2026-12-12")] } as Brief["brief"];
    expect(issues(b).map((i) => [i.id, i.label])).toEqual([["2026-12-19", "12 to 19 Dec"], ["now", "So far since then"], ["2026-12-12", "5 to 12 Dec"]]);
    expect(issues(null)).toEqual([]);
  });
  it("says how email stands", () => {
    const at = () => "today at 07:12";
    expect(mailText(undefined, at)).toContain("not set up");
    expect(mailText({ ready: false, failed: "Set MAIL_PASSWORD too." }, at)).toBe("The last email was not sent. Set MAIL_PASSWORD too.");
    expect(mailText({ ready: true, sent: "x" }, at)).toBe("Last email sent today at 07:12.");
    expect(mailText({ ready: true }, at)).toContain("Nothing was due");
  });
});
