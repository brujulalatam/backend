import type { MigrationSet } from '@brujula/database';

/** Tables owned by the marketplace. They must stay compatible with the database the FastAPI service created. */
export const marketplaceMigrations: MigrationSet = { module: 'marketplace', migrations: [] };
