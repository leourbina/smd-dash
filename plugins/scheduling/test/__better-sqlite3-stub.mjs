// Stub for the workers test pool: emdash's root barrel eagerly pulls its
// better-sqlite3 dev-DB adapter, a native Node module that cannot load inside
// the workerd isolate. The scheduling plugin never uses it (D1 is the real
// binding), so this no-op stub satisfies the import without loading native code.
export default class StubDatabase {
  constructor() { throw new Error("better-sqlite3 is not available in the workers test pool"); }
}
