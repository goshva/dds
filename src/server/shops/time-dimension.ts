import type { TimeGrain } from "./metric-profile";
import type { SourceProfile } from "./source-profile";

export type TimeFieldStatus = "NOT_ASSESSED" | "TECHNICALLY_SUPPORTED" | "DAILY_GRAIN_VERIFIED" | "SEMANTICS_CONFIRMED";
export type TimezoneStatus = "NOT_CONFIRMED" | "ASSUMED" | "CONFIRMED";

/** Временное измерение: техническая поддержка, роль, гранулярность, семантика и таймзона — независимые характеристики. */
export interface TimeDimension {
  field: string;
  role: "source_timestamp" | "grouping_field";
  grain: TimeGrain;
  timezone: string;
  timezoneStatus: TimezoneStatus;
  fieldStatus: TimeFieldStatus;
  nullPolicy: "reject" | "quarantine";
  supported: boolean;
}

/** Дневная гранулярность допустима только для поля, объявленного как dailyTimeField профиля. */
export function resolveTimeDimension(
  profile: SourceProfile,
  field: string,
  grain: TimeGrain,
): { ok: true; dim: TimeDimension } | { ok: false; code: string } {
  const fieldStatus = profile.timeFieldStatus[field];
  if (!profile.supportedTimeFields.includes(field) || fieldStatus === undefined) return { ok: false, code: "TIME_FIELD_NOT_SUPPORTED" };
  if (!profile.supportedGrains.includes(grain)) return { ok: false, code: "GRAIN_NOT_SUPPORTED" };
  if (grain === "day" && field !== profile.dailyTimeField) return { ok: false, code: "GRAIN_NOT_SUPPORTED" };
  return {
    ok: true,
    dim: {
      field,
      role: "grouping_field",
      grain,
      timezone: profile.timezone,
      timezoneStatus: profile.timezoneStatus,
      fieldStatus,
      nullPolicy: "quarantine",
      supported: true,
    },
  };
}
