/**
 * S0 report-behaviour and upgrade gates moved into `tests/host/report/s0-report-gates.ts`
 * and run against the public Host report, presentation, upgrade, and `src/core/select/` modules.
 * Preserves the `test:s0:node`, `test:s0:bun`, and `test:s0:workerd` runner entrypoint without
 * changing root `package.json`.
 */
export {
  runS0HostSuite,
  SAMPLE_KPI_SNAPSHOT,
  SAMPLE_KPI_SNAPSHOT_V2,
  type S0HostSuiteFixtures,
  type SuiteReport,
  type TestCaseResult,
} from "../../host/report/s0-report-gates.ts";
