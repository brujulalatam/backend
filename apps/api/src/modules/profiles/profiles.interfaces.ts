export interface Profile {
  wallet: string;
  display_name: string;
  email: string;
  role: string;
  /** False until the wallet saves its profile for the first time. */
  registered: boolean;
  created_at: number | null;
}

export interface ProfileInput {
  display_name: string;
  email: string;
}
