/** The JSON text of a `ReporterHostConfig`. */
declare const __REPORTER_HOST_CONFIG__: string;

interface ReporterHostConfig {
  reporters: { path: string; options: Record<string, unknown> }[];
  numTotalTestSuites: number;
  startTime: number;
  rootDir: string;
  bail: number;
  ci: boolean;
  collectCoverage: boolean;
  coverageDirectory: string;
  maxWorkers: number;
  passWithNoTests: boolean;
  testNamePattern: string | null;
  testTimeout: number;
  updateSnapshot: "all" | "new" | "none";
  watch: boolean;
}
