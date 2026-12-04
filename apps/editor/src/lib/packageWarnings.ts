/** Optional structured companions to legacy warnings. Unknown codes stay verbatim. */
export interface PackageWarningDetail {
  code: string;
  warningIndex: number;
  effectIds?: string[];
}

export interface PackageWarnings {
  warnings: string[];
  warningDetails?: PackageWarningDetail[];
}
