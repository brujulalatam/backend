import type { Page } from '@brujula/http';
import type { WebRepo } from '@/types';

export interface RepositoriesPage extends Page<WebRepo> {
  /** The name of the GitHub App. */
  appSlug: string;
  /** Where to install Lyzard on more repositories. */
  installUrl: string;
}

export interface QueuedReview {
  owner: string;
  repo: string;
  number: number;
  status: 'queued';
}
