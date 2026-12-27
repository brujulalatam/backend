import type { AccessView, WebUser } from '@/types';

/** The signed-in person and what they may use. */
export interface Me {
  user: WebUser;
  access: AccessView;
}

export type Decision = 'approved' | 'blocked';
