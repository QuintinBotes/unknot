import { DDL_V1, Store } from '../../runtime/state/store.mjs';
import { MIGRATIONS, runMigrations } from '../../runtime/state/migrations.mjs';

export const SCHEMA_18 = MIGRATIONS.filter(({ id }) => id <= 18);

// Exercise historical on-disk layouts and their resumable packers at the
// compatibility level that shipped them.
export class Schema18Store extends Store {
  migrate() {
    return runMigrations(this.db, { ddl: DDL_V1, migrations: SCHEMA_18 });
  }
}
