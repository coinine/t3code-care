import * as Schema from "effect/Schema";

export const EFFORT_TONE_COLORS_STORAGE_KEY = "t3code:effort-tone-colors";

export const EFFORT_TONES = ["blue", "blue-glow", "amber", "ultra", "persistent"] as const;
export type EffortTone = (typeof EFFORT_TONES)[number];

// Allows standard CSS color notations (hex, rgb/rgba, hsl/hsla, oklch/oklab) without CSS injection.
const SAFE_CSS_COLOR_PATTERN =
  /^\s*(?:#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|(?:rgb|rgba|hsl|hsla|oklch|oklab)\(\s*[0-9.%+\-,\s/a-zA-Z]+\s*\))\s*$/;

export const SafeCssColor = Schema.String.check(Schema.isPattern(SAFE_CSS_COLOR_PATTERN));

const StaticToneConfigSchema = Schema.Struct({
  fill: Schema.optionalKey(SafeCssColor),
  textLight: Schema.optionalKey(SafeCssColor),
  textDark: Schema.optionalKey(SafeCssColor),
});

const GradientToneConfigSchema = Schema.Struct({
  gradient: Schema.optionalKey(
    Schema.Array(SafeCssColor).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  ),
  textLight: Schema.optionalKey(SafeCssColor),
  textDark: Schema.optionalKey(SafeCssColor),
});

const PersistentToneConfigSchema = Schema.Struct({
  gradient: Schema.optionalKey(
    Schema.Array(SafeCssColor).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  ),
  glow: Schema.optionalKey(SafeCssColor),
  textLight: Schema.optionalKey(SafeCssColor),
  textDark: Schema.optionalKey(SafeCssColor),
});

export const EffortToneColorsOverrideSchema = Schema.Struct({
  blue: Schema.optionalKey(StaticToneConfigSchema),
  "blue-glow": Schema.optionalKey(GradientToneConfigSchema),
  amber: Schema.optionalKey(GradientToneConfigSchema),
  ultra: Schema.optionalKey(GradientToneConfigSchema),
  persistent: Schema.optionalKey(PersistentToneConfigSchema),
});

export type EffortToneColorsOverride = typeof EffortToneColorsOverrideSchema.Type;

const decodeEffortToneColorsOverride = Schema.decodeUnknownSync(EffortToneColorsOverrideSchema);

export interface ResolvedEffortToneColors {
  readonly blue: {
    readonly fill: string;
    readonly textLight: string;
    readonly textDark: string;
  };
  readonly "blue-glow": {
    readonly gradient: readonly string[];
    readonly textLight: string;
    readonly textDark: string;
  };
  readonly amber: {
    readonly gradient: readonly string[];
    readonly textLight: string;
    readonly textDark: string;
  };
  readonly ultra: {
    readonly gradient: readonly string[];
    readonly textLight: string;
    readonly textDark: string;
  };
  readonly persistent: {
    readonly gradient: readonly string[];
    readonly glow: string;
    readonly textLight: string;
    readonly textDark: string;
  };
}

export const DEFAULT_EFFORT_TONE_COLORS: ResolvedEffortToneColors = {
  blue: {
    fill: "#0087ff",
    textLight: "#0050ac",
    textDark: "#78bdff",
  },
  "blue-glow": {
    gradient: ["#0046c7", "#0b84ff", "#38bdf8", "#1d6bf3"],
    textLight: "#0062cc",
    textDark: "#60b5ff",
  },
  amber: {
    gradient: ["#b45309", "#ea580c", "#f59e0b", "#d97706"],
    textLight: "#c2540a",
    textDark: "#fbbf24",
  },
  ultra: {
    gradient: ["#193edd", "#9273ff", "#a55eff", "#6859fd"],
    textLight: "#8040ed",
    textDark: "#c19aff",
  },
  persistent: {
    gradient: ["#321761", "#654489", "#503678"],
    glow: "#7750b4",
    textLight: "#572994",
    textDark: "#d3adff",
  },
};

export const EMPTY_EFFORT_TONE_COLORS_OVERRIDE: EffortToneColorsOverride = {};

export function resolveEffortToneColors(
  override: EffortToneColorsOverride | null | undefined,
): ResolvedEffortToneColors {
  const o = override ?? EMPTY_EFFORT_TONE_COLORS_OVERRIDE;
  return {
    blue: {
      fill: o.blue?.fill?.trim() || DEFAULT_EFFORT_TONE_COLORS.blue.fill,
      textLight: o.blue?.textLight?.trim() || DEFAULT_EFFORT_TONE_COLORS.blue.textLight,
      textDark: o.blue?.textDark?.trim() || DEFAULT_EFFORT_TONE_COLORS.blue.textDark,
    },
    "blue-glow": {
      gradient:
        o["blue-glow"]?.gradient?.map((c) => c.trim()) ??
        DEFAULT_EFFORT_TONE_COLORS["blue-glow"].gradient,
      textLight:
        o["blue-glow"]?.textLight?.trim() || DEFAULT_EFFORT_TONE_COLORS["blue-glow"].textLight,
      textDark:
        o["blue-glow"]?.textDark?.trim() || DEFAULT_EFFORT_TONE_COLORS["blue-glow"].textDark,
    },
    amber: {
      gradient:
        o.amber?.gradient?.map((c) => c.trim()) ?? DEFAULT_EFFORT_TONE_COLORS.amber.gradient,
      textLight: o.amber?.textLight?.trim() || DEFAULT_EFFORT_TONE_COLORS.amber.textLight,
      textDark: o.amber?.textDark?.trim() || DEFAULT_EFFORT_TONE_COLORS.amber.textDark,
    },
    ultra: {
      gradient:
        o.ultra?.gradient?.map((c) => c.trim()) ?? DEFAULT_EFFORT_TONE_COLORS.ultra.gradient,
      textLight: o.ultra?.textLight?.trim() || DEFAULT_EFFORT_TONE_COLORS.ultra.textLight,
      textDark: o.ultra?.textDark?.trim() || DEFAULT_EFFORT_TONE_COLORS.ultra.textDark,
    },
    persistent: {
      gradient:
        o.persistent?.gradient?.map((c) => c.trim()) ??
        DEFAULT_EFFORT_TONE_COLORS.persistent.gradient,
      glow: o.persistent?.glow?.trim() || DEFAULT_EFFORT_TONE_COLORS.persistent.glow,
      textLight: o.persistent?.textLight?.trim() || DEFAULT_EFFORT_TONE_COLORS.persistent.textLight,
      textDark: o.persistent?.textDark?.trim() || DEFAULT_EFFORT_TONE_COLORS.persistent.textDark,
    },
  };
}

export function isDefaultEffortToneColors(
  override: EffortToneColorsOverride | null | undefined,
): boolean {
  const resolved = resolveEffortToneColors(override);
  return JSON.stringify(resolved) === JSON.stringify(DEFAULT_EFFORT_TONE_COLORS);
}

export function formatEffortToneColorsJson(
  override: EffortToneColorsOverride | null | undefined,
): string {
  return JSON.stringify(resolveEffortToneColors(override), null, 2);
}

const KNOWN_TONE_KEYS = new Set<string>(EFFORT_TONES);
const ALLOWED_FIELDS_BY_TONE: Record<EffortTone, ReadonlySet<string>> = {
  blue: new Set(["fill", "textLight", "textDark"]),
  "blue-glow": new Set(["gradient", "textLight", "textDark"]),
  amber: new Set(["gradient", "textLight", "textDark"]),
  ultra: new Set(["gradient", "textLight", "textDark"]),
  persistent: new Set(["gradient", "glow", "textLight", "textDark"]),
};

export type EffortToneColorsValidationError =
  | { readonly kind: "invalid-json" }
  | { readonly kind: "not-object" }
  | { readonly kind: "unknown-tone"; readonly tone: string }
  | { readonly kind: "tone-not-object"; readonly tone: string }
  | {
      readonly kind: "unknown-field";
      readonly tone: string;
      readonly field: string;
      readonly allowed: readonly string[];
    }
  | { readonly kind: "invalid-color" };

export type ParseEffortToneColorsResult =
  | { readonly ok: true; readonly override: EffortToneColorsOverride }
  | { readonly ok: false; readonly error: EffortToneColorsValidationError };

export function parseEffortToneColorsJson(raw: string): ParseEffortToneColorsResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, override: EMPTY_EFFORT_TONE_COLORS_OVERRIDE };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: { kind: "invalid-json" } };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: { kind: "not-object" } };
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (!KNOWN_TONE_KEYS.has(key)) {
      return { ok: false, error: { kind: "unknown-tone", tone: key } };
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return { ok: false, error: { kind: "tone-not-object", tone: key } };
    }
    const allowedFields = ALLOWED_FIELDS_BY_TONE[key as EffortTone];
    for (const field of Object.keys(value)) {
      if (!allowedFields.has(field)) {
        return {
          ok: false,
          error: {
            kind: "unknown-field",
            tone: key,
            field,
            allowed: Array.from(allowedFields),
          },
        };
      }
    }
  }
  try {
    const rawValue: unknown = parsed;
    const decoded = decodeEffortToneColorsOverride(rawValue);
    return {
      ok: true,
      override: isDefaultEffortToneColors(decoded) ? EMPTY_EFFORT_TONE_COLORS_OVERRIDE : decoded,
    };
  } catch {
    return { ok: false, error: { kind: "invalid-color" } };
  }
}

function buildLinearGradient(colors: readonly string[], mode: "standard" | "persistent"): string {
  if (colors.length === 2) {
    return `linear-gradient(110deg, ${colors[0]}, ${colors[1]})`;
  }
  if (colors.length === 3) {
    const mid = mode === "persistent" ? "82%" : "50%";
    return `linear-gradient(110deg, ${colors[0]}, ${colors[1]} ${mid}, ${colors[2]})`;
  }
  return `linear-gradient(110deg, ${colors[0]}, ${colors[1]} 37%, ${colors[2]} 63%, ${colors[3]})`;
}

const EFFORT_CSS_VARIABLES = [
  "--effort-blue-fill",
  "--effort-blue-text-light",
  "--effort-blue-text-dark",
  "--effort-blue-glow-sky",
  "--effort-blue-glow-text-light",
  "--effort-blue-glow-text-dark",
  "--effort-amber-sky",
  "--effort-amber-text-light",
  "--effort-amber-text-dark",
  "--effort-ultra-sky",
  "--effort-ultra-text-light",
  "--effort-ultra-text-dark",
  "--effort-persistent-sky",
  "--effort-persistent-text-light",
  "--effort-persistent-text-dark",
] as const;

export function applyEffortToneColors(
  root: HTMLElement,
  override: EffortToneColorsOverride | null | undefined,
): void {
  if (isDefaultEffortToneColors(override)) {
    for (const variable of EFFORT_CSS_VARIABLES) {
      root.style.removeProperty(variable);
    }
    return;
  }

  const colors = resolveEffortToneColors(override);
  root.style.setProperty("--effort-blue-fill", colors.blue.fill);
  root.style.setProperty("--effort-blue-text-light", colors.blue.textLight);
  root.style.setProperty("--effort-blue-text-dark", colors.blue.textDark);

  root.style.setProperty(
    "--effort-blue-glow-sky",
    buildLinearGradient(colors["blue-glow"].gradient, "standard"),
  );
  root.style.setProperty("--effort-blue-glow-text-light", colors["blue-glow"].textLight);
  root.style.setProperty("--effort-blue-glow-text-dark", colors["blue-glow"].textDark);

  root.style.setProperty(
    "--effort-amber-sky",
    buildLinearGradient(colors.amber.gradient, "standard"),
  );
  root.style.setProperty("--effort-amber-text-light", colors.amber.textLight);
  root.style.setProperty("--effort-amber-text-dark", colors.amber.textDark);

  root.style.setProperty(
    "--effort-ultra-sky",
    buildLinearGradient(colors.ultra.gradient, "standard"),
  );
  root.style.setProperty("--effort-ultra-text-light", colors.ultra.textLight);
  root.style.setProperty("--effort-ultra-text-dark", colors.ultra.textDark);

  root.style.setProperty(
    "--effort-persistent-sky",
    `radial-gradient(ellipse 55% 190% at 51% 0%, ${colors.persistent.glow}, transparent), ${buildLinearGradient(colors.persistent.gradient, "persistent")}`,
  );
  root.style.setProperty("--effort-persistent-text-light", colors.persistent.textLight);
  root.style.setProperty("--effort-persistent-text-dark", colors.persistent.textDark);
}
