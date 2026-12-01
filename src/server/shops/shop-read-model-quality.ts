import type { MetricSemanticsStatus } from "./metric-profile";
import type { ShopMetricQualityCheck, ShopMetricSeries } from "./shop-metric-read-types";

export type QualityStatus = "PASS" | "FAIL" | "INCOMPLETE";
export type DataStatus = "READY" | "NOT_READY" | "NO_DATA" | "QUALITY_INCOMPLETE";
export type HistoryStatus = "READY" | "NOT_READY" | "NO_DATA";
export type ForecastStatus = "DISABLED" | "ENABLED";

export interface QualityInterpretation {
  status: QualityStatus;
  mandatoryChecks: string | null;
  verification: string | null;
}

/**
 * Обязательные проверки для публикации фактов: `mandatory_checks` = PASS и `verification` = SQLITE_VERIFY_PASS.
 * Отсутствие проверки или неполный результат не дают права отдавать историю как достоверные данные.
 */
export function interpretQuality(checks: readonly ShopMetricQualityCheck[]): QualityInterpretation {
  const mandatoryChecks = checks.find((check) => check.name === "mandatory_checks")?.status ?? null;
  const verification = checks.find((check) => check.name === "verification")?.status ?? null;
  if (mandatoryChecks === null || verification === null) return { status: "INCOMPLETE", mandatoryChecks, verification };
  if (mandatoryChecks !== "PASS" || verification === "SQLITE_VERIFY_FAIL") return { status: "FAIL", mandatoryChecks, verification };
  if (verification !== "SQLITE_VERIFY_PASS") return { status: "INCOMPLETE", mandatoryChecks, verification };
  return { status: "PASS", mandatoryChecks, verification };
}

/** Семантика метрики берётся из реестра без переинтерпретации. */
export function metricStatusOf(semanticsStatus: MetricSemanticsStatus): MetricSemanticsStatus {
  return semanticsStatus;
}

/** Прогноз доступен только при подтверждённой семантике и forecastEligible. */
export function forecastStatusOf(series: Pick<ShopMetricSeries, "forecastEligible" | "semanticsStatus">): ForecastStatus {
  return series.forecastEligible && series.semanticsStatus === "CONFIRMED" ? "ENABLED" : "DISABLED";
}

export function reasonForQuality(status: QualityStatus): string | null {
  if (status === "PASS") return null;
  return status === "FAIL" ? "QUALITY_FAILED" : "QUALITY_INCOMPLETE";
}
