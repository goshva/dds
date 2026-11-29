export interface RetryCounters { loginRetries: number; metadataRetries: number; fetchRetries: number; totalRetries: number }



/** Единый контекст повторов на весь жизненный цикл задания: один runId — один набор счётчиков. */
export interface RetryContext {
  runId: string;
  counters: RetryCounters;
  onRetry?: (event: RetryEvent) => void;
  /** Сессия аутентификации: повторная аутентификация не выполняется после успеха. */
  authenticated: boolean;
}

export interface RetryEvent { stage: "login" | "metadata" | "fetch"; attempt: number; status?: number }

export function newRetryCounters(): RetryCounters {
  return { loginRetries: 0, metadataRetries: 0, fetchRetries: 0, totalRetries: 0 };
}

/** Фабрика не использует глобальное состояние: контекст одного задания недоступен другому. */
export function createRetryContext(runId: string, onRetry?: (event: RetryEvent) => void): RetryContext {
  return { runId, counters: newRetryCounters(), onRetry, authenticated: false };
}

export function registerRetry(context: RetryContext, stage: "login" | "metadata" | "fetch", attempt: number, status?: number): void {
  if (stage === "login") context.counters.loginRetries++;
  else if (stage === "metadata") context.counters.metadataRetries++;
  else context.counters.fetchRetries++;
  context.counters.totalRetries++;
  context.onRetry?.({ stage, attempt, status });
}

export function countersSum(counters: RetryCounters): number {
  return counters.loginRetries + counters.metadataRetries + counters.fetchRetries;
}
