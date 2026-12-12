import type { SessionConfig } from './registry';

/**
 * Driver build options (v0.10: Remote, Grid & Custom Browsers).
 *
 * Pure functions that turn CLI/daemon flags into a selenium-webdriver
 * Builder configuration. Extracted from src/daemon/server.ts so the
 * parsing and capability-assembly logic is unit-testable; the daemon
 * applies the returned spec to its Builder.
 */

export interface DriverSpecInput {
  browserName: 'chrome' | 'edge' | 'firefox' | 'safari';
  headed: boolean;
  cdpEndpoint?: string;
  profilePath?: string;
  /** --endpoint=<url>: connect to Selenium Grid 4 / remote WebDriver. */
  endpoint?: string;
  /** --browser-args="...": pass-through browser launch arguments. */
  browserArgs?: string[];
  /** --capabilities=<json>: pass-through arbitrary W3C capabilities. */
  capabilities?: Record<string, unknown>;
  /** --browser-binary=<path>: custom browser executable (overrides env binary). */
  browserBinary?: string;
  /** --driver-binary=<path>: custom driver executable (bypasses selenium-manager). */
  driverBinary?: string;
  /** env binary overrides (SE_CHROME_BINARY / SE_EDGE_BINARY / SE_FIREFOX_BINARY). */
  envBinaries?: { chrome?: string; edge?: string; firefox?: string };
}

export interface DriverSpec {
  /** selenium-webdriver browser name ('MicrosoftEdge' for edge). */
  seleniumBrowserName: string;
  /** Remote WebDriver / Grid URL, when --endpoint is set. */
  usingServer?: string;
  /** Custom driver executable, when --driver-binary is set. */
  driverBinary?: string;
  /** Capabilities merged from --capabilities (and defaults set by daemon). */
  extraCapabilities: Record<string, unknown>;
  chromeOptions?: {
    args?: string[];
    excludeSwitches?: string[];
    debuggerAddress?: string;
    binary?: string;
  };
  edgeOptions?: {
    args?: string[];
    excludeSwitches?: string[];
    debuggerAddress?: string;
    binary?: string;
  };
  firefoxOptions?: {
    args?: string[];
    profile?: string;
    binary?: string;
  };
}

/** The profile path travels in SessionConfig as `profilePath` (used by caller). */
export type { SessionConfig };

/**
 * Parse a `--browser-args="..."` string into individual arguments.
 * Supports space separation and single/double-quoted groups anywhere in
 * a token:
 *   `--disable-gpu --user-agent="Mozilla/5.0 test"` → ['--disable-gpu', '--user-agent=Mozilla/5.0 test']
 */
export function parseBrowserArgs(input: string): string[] {
  const out: string[] = [];
  let current = '';
  let inToken = false;
  let quote: string | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === ' ' || ch === '\t') {
      if (inToken) {
        out.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) out.push(current);
  return out;
}

/**
 * Parse a `--capabilities=<json>` string into a W3C capabilities object.
 * Throws with a clear message on invalid JSON or non-object values.
 */
export function parseCapabilities(input: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch (e: any) {
    throw new Error(`Invalid --capabilities JSON: ${e.message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('--capabilities must be a JSON object, e.g. --capabilities=\'{"acceptInsecureCerts":true}\'');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Capability keys that se-cli manages internally and must NOT be
 * overridable via `--capabilities`. Overriding these would silently break
 * core features: `webSocketUrl` gates the BiDi (Network/Debugging)
 * commands, `unhandledPromptBehavior` keeps dialog commands working,
 * `browserName` drives the Builder browser selection, and the
 * `*:Options` keys would clobber --browser-args/--browser-binary.
 */
export const RESERVED_CAPABILITY_KEYS = new Set<string>([
  'webSocketUrl',
  'unhandledPromptBehavior',
  'browserName',
  'goog:chromeOptions',
  'ms:edgeOptions',
  'moz:firefoxOptions',
  'safari:options',
]);

/**
 * Reject user-supplied capabilities that would override internally managed
 * keys. Throws with the offending key names so the failure is actionable.
 */
export function validateCapabilities(capabilities: Record<string, unknown>): void {
  const conflicts = Object.keys(capabilities).filter((k) => RESERVED_CAPABILITY_KEYS.has(k));
  if (conflicts.length > 0) {
    throw new Error(
      `--capabilities cannot override internal keys: ${conflicts.join(', ')}. ` +
      'These are managed by se-cli (BiDi/dialog/browser/options); use --browser-args, ' +
      '--browser-binary or --driver-binary instead.'
    );
  }
}

/**
 * Compose the Builder spec from daemon flags. Chromium throttling flags
 * are only added in headless mode without a CDP attach (same policy as
 * before, now centralized here).
 */
export function buildDriverSpec(input: DriverSpecInput): DriverSpec {
  const { browserName, headed, cdpEndpoint, profilePath } = input;
  const seleniumBrowserName = browserName === 'edge' ? 'MicrosoftEdge' : browserName;
  const userArgs = input.browserArgs ?? [];
  // D1: user --capabilities must not override keys se-cli manages internally.
  validateCapabilities(input.capabilities ?? {});
  const extraCapabilities: Record<string, unknown> = { ...(input.capabilities ?? {}) };

  const chromiumDefaults = [
    '--disable-logging', '--log-level=3', '--disable-breakpad',
  ];
  const headlessThrottling = [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ];

  // D2: a remote/Grid endpoint means the driver is hosted remotely, so a
  // local --driver-binary would be silently ignored by selenium-webdriver.
  // Fail fast instead of letting the user believe it takes effect.
  if (input.endpoint && input.driverBinary) {
    throw new Error('--endpoint and --driver-binary are mutually exclusive: with a remote WebDriver/Grid the driver runs on the server, so a local driver binary is not used. Omit --driver-binary when attaching to --endpoint.');
  }

  const spec: DriverSpec = { seleniumBrowserName, extraCapabilities };
  if (input.endpoint) spec.usingServer = input.endpoint;
  if (input.driverBinary) spec.driverBinary = input.driverBinary;

  if (browserName === 'chrome' || browserName === 'edge') {
    const isChrome = browserName === 'chrome';
    if (cdpEndpoint) {
      // An attached browser is already running. Chromium drivers parse a
      // different set of options for attach and reject launch-only switches.
      const options = { debuggerAddress: cdpEndpoint };
      if (isChrome) spec.chromeOptions = options;
      else spec.edgeOptions = options;
      return spec;
    }
    const args = [...chromiumDefaults];
    if (!headed) args.push(...headlessThrottling);
    if (profilePath) args.push(`--user-data-dir=${profilePath}`);
    // D3: drop duplicate flags so a user-arg like --headless never
    // overrides se-cli's own defaults in an unpredictable order.
    const seen = new Set(args);
    for (const a of userArgs) {
      if (!seen.has(a)) {
        args.push(a);
        seen.add(a);
      }
    }
    const opts: DriverSpec['chromeOptions'] = {
      args,
      excludeSwitches: ['enable-logging', 'disable-extensions'],
    };
    const binary = input.browserBinary || input.envBinaries?.[browserName];
    if (binary) opts.binary = binary;
    if (isChrome) spec.chromeOptions = opts;
    else spec.edgeOptions = opts;
  } else if (browserName === 'firefox') {
    const opts: DriverSpec['firefoxOptions'] = {};
    const args: string[] = [];
    if (!headed) args.push('-headless');
    if (userArgs.length > 0) {
      const seen = new Set(args);
      for (const a of userArgs) {
        if (!seen.has(a)) {
          args.push(a);
          seen.add(a);
        }
      }
    }
    if (args.length > 0) opts.args = args;
    if (profilePath) opts.profile = profilePath;
    const binary = input.browserBinary || input.envBinaries?.firefox;
    if (binary) opts.binary = binary;
    spec.firefoxOptions = opts;
  }
  // safari: no options needed — safaridriver needs no browserOptions.

  return spec;
}
