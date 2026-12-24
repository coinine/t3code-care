import { describe, expect, it } from "vite-plus/test";

import {
  applyEffortToneColors,
  DEFAULT_EFFORT_TONE_COLORS,
  EMPTY_EFFORT_TONE_COLORS_OVERRIDE,
  formatEffortToneColorsJson,
  isDefaultEffortToneColors,
  parseEffortToneColorsJson,
  resolveEffortToneColors,
} from "./appearanceEffortColors";

describe("appearanceEffortColors", () => {
  it("parses partial overrides and merges with defaults", () => {
    const result = parseEffortToneColorsJson(
      JSON.stringify({
        amber: {
          gradient: ["#047857", "#10b981", "#14b8a6", "#0891b2"],
          textLight: "#0f766e",
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const resolved = resolveEffortToneColors(result.override);
    expect(resolved.amber.gradient).toEqual(["#047857", "#10b981", "#14b8a6", "#0891b2"]);
    expect(resolved.amber.textLight).toBe("#0f766e");
    expect(resolved.amber.textDark).toBe(DEFAULT_EFFORT_TONE_COLORS.amber.textDark);
    expect(resolved.ultra).toEqual(DEFAULT_EFFORT_TONE_COLORS.ultra);
    expect(isDefaultEffortToneColors(result.override)).toBe(false);
  });

  it("normalizes default JSON back to an empty override", () => {
    const result = parseEffortToneColorsJson(
      formatEffortToneColorsJson(EMPTY_EFFORT_TONE_COLORS_OVERRIDE),
    );
    expect(result).toEqual({ ok: true, override: EMPTY_EFFORT_TONE_COLORS_OVERRIDE });
  });

  it("rejects unknown tone keys, unknown fields, and unsafe CSS values", () => {
    expect(parseEffortToneColorsJson('{"unknown": {}}').ok).toBe(false);
    expect(parseEffortToneColorsJson('{"blue": {"gradient": ["#000", "#fff"]}}').ok).toBe(false);
    expect(parseEffortToneColorsJson('{"blue": {"fill": "red; background: url(x)"}}').ok).toBe(
      false,
    );
    expect(parseEffortToneColorsJson('{"amber": {"gradient": ["#000"]}}').ok).toBe(false);
  });

  it("applies and clears CSS custom properties on the root element", () => {
    const props = new Map<string, string>();
    const fakeRoot = {
      style: {
        setProperty: (key: string, value: string) => props.set(key, value),
        removeProperty: (key: string) => props.delete(key),
      },
    } as unknown as HTMLElement;

    applyEffortToneColors(fakeRoot, {
      amber: {
        gradient: ["#047857", "#10b981"],
        textLight: "#0f766e",
        textDark: "#2dd4bf",
      },
    });
    expect(props.get("--effort-amber-sky")).toBe("linear-gradient(110deg, #047857, #10b981)");
    expect(props.get("--effort-amber-text-light")).toBe("#0f766e");
    expect(props.get("--effort-amber-text-dark")).toBe("#2dd4bf");

    applyEffortToneColors(fakeRoot, EMPTY_EFFORT_TONE_COLORS_OVERRIDE);
    expect(props.size).toBe(0);
  });
});
