// 核の入出力契約の問題（issue）の形。設計 §3.6・§5.4。
export type IssueClass = 'validity' | 'protection' | 'request' | 'advice';
export type Severity = 'error' | 'warning' | 'info';

export interface Issue {
  readonly code: string;
  readonly class: IssueClass;
  readonly severity: Severity;
  readonly target: Readonly<Record<string, unknown>> | null;
  readonly message: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

export type OpStatus = 'applied' | 'rejected' | 'skipped';

export interface OpResult {
  readonly opId: string;
  readonly status: OpStatus;
  readonly issues?: readonly Issue[];
}

/** §3.6 の出力。 */
export interface CoreResult {
  readonly ok: boolean;
  readonly baseRevision: number;
  readonly resultRevision: number;
  readonly results: readonly OpResult[];
}
