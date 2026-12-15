export type TvboxCategory =
  | 'cms'
  | 'bridge'
  | 'adapter'
  | 'filtered'
  | 'unknown';

export type TvboxStage =
  | 'unverified'
  | 'protocol-failed'
  | 'search-verified'
  | 'detail-verified'
  | 'episodes-verified';

export interface TvboxSite {
  id: string;
  key: string;
  name: string;
  type: number | null;
  category: TvboxCategory;
  reason: string;
  stage: TvboxStage;
  host?: string;
  searchable?: boolean;
  quickSearch?: boolean;
  dependencies: string[];
  duplicate?:
    | 'subscription'
    | 'formal'
    | 'candidate'
    | 'waiting'
    | 'other-subscription'
    | 'cooldown';
  change?: 'added' | 'unchanged' | 'changed';
  /** Plugin sites only: whether the current Bridge can run this site. */
  bridge?: TvboxBridgePlan;
}

export interface TvboxBridgePlan {
  status: 'compatible' | 'skipped' | 'offline';
  reason?: string;
  /** Owner previously stopped this site; it stays unchecked by default. */
  disabled?: boolean;
}

export interface TvboxIssue {
  code: string;
  host?: string;
  status?: number;
  recoverableChild?: boolean;
}

export interface TvboxPreview {
  id?: string;
  subscriptionId: string;
  expiresAt?: number;
  digest: string;
  sites: TvboxSite[];
  issues: TvboxIssue[];
  removed: string[];
  partial?: boolean;
}
