import { describe, it, expect } from 'vitest';
import {
  parseBrowserArgs,
  parseCapabilities,
  buildDriverSpec,
  DriverSpecInput,
} from '../../src/driver-options';

describe('parseBrowserArgs', () => {
  it('splits space-separated flags', () => {
    expect(parseBrowserArgs('--disable-gpu --lang=zh-CN --headless')).toEqual([
      '--disable-gpu', '--lang=zh-CN', '--headless',
    ]);
  });

  it('groups quoted values with spaces', () => {
    expect(parseBrowserArgs('--user-agent="Mozilla/5.0 test" --foo')).toEqual([
      '--user-agent=Mozilla/5.0 test', '--foo',
    ]);
  });

  it('supports single quotes too', () => {
    expect(parseBrowserArgs("--lang='zh CN'")).toEqual(['--lang=zh CN']);
  });

  it('returns empty array for empty or whitespace input', () => {
    expect(parseBrowserArgs('')).toEqual([]);
    expect(parseBrowserArgs('   ')).toEqual([]);
  });
});

describe('parseCapabilities', () => {
  it('parses a valid JSON object', () => {
    expect(parseCapabilities('{"acceptInsecureCerts":true,"browserName":"chrome"}')).toEqual({
      acceptInsecureCerts: true,
      browserName: 'chrome',
    });
  });

  it('throws on invalid JSON', () => {
    expect(() => parseCapabilities('not-json')).toThrow(/Invalid --capabilities JSON/);
  });

  it('throws on non-object JSON (array / null / primitive)', () => {
    expect(() => parseCapabilities('[1,2]')).toThrow(/must be a JSON object/);
    expect(() => parseCapabilities('null')).toThrow(/must be a JSON object/);
    expect(() => parseCapabilities('"str"')).toThrow(/must be a JSON object/);
  });
});

describe('buildDriverSpec', () => {
  const base: DriverSpecInput = { browserName: 'chrome', headed: false };

  it('maps edge to MicrosoftEdge and chrome/firefox as-is', () => {
    expect(buildDriverSpec({ browserName: 'edge', headed: true }).seleniumBrowserName).toBe('MicrosoftEdge');
    expect(buildDriverSpec({ browserName: 'chrome', headed: true }).seleniumBrowserName).toBe('chrome');
    expect(buildDriverSpec({ browserName: 'firefox', headed: true }).seleniumBrowserName).toBe('firefox');
  });

  it('sets usingServer when endpoint is provided', () => {
    const spec = buildDriverSpec({ ...base, endpoint: 'http://grid:4444/wd/hub' });
    expect(spec.usingServer).toBe('http://grid:4444/wd/hub');
  });

  it('omits usingServer when no endpoint', () => {
    expect(buildDriverSpec(base).usingServer).toBeUndefined();
  });

  it('appends user browser args to chrome headless defaults', () => {
    const spec = buildDriverSpec({ ...base, browserArgs: ['--disable-gpu', '--lang=zh-CN'] });
    expect(spec.chromeOptions!.args).toContain('--headless=new');
    expect(spec.chromeOptions!.args).toContain('--disable-gpu');
    expect(spec.chromeOptions!.args).toContain('--lang=zh-CN');
    // defaults preserved
    expect(spec.chromeOptions!.args).toContain('--no-sandbox');
  });

  it('merges capabilities into extraCapabilities', () => {
    const spec = buildDriverSpec({ ...base, capabilities: { acceptInsecureCerts: true, 'goog:loggingPrefs': { browser: 'ALL' } } });
    expect(spec.extraCapabilities.acceptInsecureCerts).toBe(true);
    expect((spec.extraCapabilities['goog:loggingPrefs'] as any).browser).toBe('ALL');
  });

  it('applies env binary override for chrome when set', () => {
    const spec = buildDriverSpec({ ...base, envBinaries: { chrome: 'C:\\custom\\chrome.exe' } });
    expect(spec.chromeOptions!.binary).toBe('C:\\custom\\chrome.exe');
  });

  it('does not set binary when env binary absent', () => {
    expect(buildDriverSpec(base).chromeOptions!.binary).toBeUndefined();
  });

  it('builds firefox options with -headless when not headed', () => {
    const spec = buildDriverSpec({ browserName: 'firefox', headed: false });
    expect(spec.firefoxOptions!.args).toContain('-headless');
  });

  it.each(['chrome', 'edge'] as const)('only sends debuggerAddress when attaching to %s', (browserName) => {
    const spec = buildDriverSpec({
      ...base,
      browserName,
      cdpEndpoint: '127.0.0.1:9222',
      profilePath: '/tmp/profile',
      browserBinary: '/tmp/chromium',
      browserArgs: ['--lang=en'],
    });
    const options = browserName === 'chrome' ? spec.chromeOptions : spec.edgeOptions;
    expect(options).toEqual({ debuggerAddress: '127.0.0.1:9222' });
  });

  it('combines endpoint + browserArgs + capabilities together', () => {
    const spec = buildDriverSpec({
      browserName: 'edge',
      headed: false,
      endpoint: 'http://grid:4444',
      browserArgs: ['--foo'],
      capabilities: { platformName: 'linux' },
    });
    expect(spec.usingServer).toBe('http://grid:4444');
    expect(spec.edgeOptions!.args).toContain('--foo');
    expect(spec.extraCapabilities.platformName).toBe('linux');
  });

  // v0.10 hardening: reserved capability keys, endpoint+driver-binary
  // conflict, duplicate user args.

  it('rejects --capabilities that override internal keys (webSocketUrl)', () => {
    expect(() => buildDriverSpec({ ...base, capabilities: { webSocketUrl: false } }))
      .toThrow(/cannot override internal keys: webSocketUrl/);
  });

  it('rejects --capabilities that override internal keys (browserName / options)', () => {
    for (const bad of [{ browserName: 'edge' }, { 'goog:chromeOptions': { args: ['--x'] } }]) {
      expect(() => buildDriverSpec({ ...base, capabilities: bad })).toThrow(/cannot override internal keys/);
    }
  });

  it('allows non-reserved capabilities through unchanged', () => {
    const spec = buildDriverSpec({ ...base, capabilities: { acceptInsecureCerts: true, platformName: 'linux' } });
    expect(spec.extraCapabilities.acceptInsecureCerts).toBe(true);
    expect(spec.extraCapabilities.platformName).toBe('linux');
  });

  it('rejects --endpoint + --driver-binary combination', () => {
    expect(() => buildDriverSpec({
      browserName: 'chrome',
      headed: true,
      endpoint: 'http://grid:4444/wd/hub',
      driverBinary: '/opt/chromedriver',
    })).toThrow(/mutually exclusive/);
  });

  it('dedupes user args that collide with chromium defaults', () => {
    const spec = buildDriverSpec({ ...base, browserArgs: ['--headless=new', '--disable-gpu', '--lang=zh-CN'] });
    const args = spec.chromeOptions!.args;
    expect(args.filter((a) => a === '--headless=new')).toHaveLength(1);
    expect(args.filter((a) => a === '--disable-gpu')).toHaveLength(1);
    expect(args.filter((a) => a === '--lang=zh-CN')).toHaveLength(1);
  });

  it('dedupes firefox -headless when user passes it again', () => {
    const spec = buildDriverSpec({ browserName: 'firefox', headed: false, browserArgs: ['-headless', '--width=100'] });
    const args = spec.firefoxOptions!.args!;
    expect(args.filter((a) => a === '-headless')).toHaveLength(1);
    expect(args).toContain('--width=100');
  });

  // v0.10 batch 2: custom browser & driver binaries.

  it('uses --browser-binary over env binary for chrome', () => {
    const spec = buildDriverSpec({
      browserName: 'chrome',
      headed: true,
      browserBinary: 'C:\\custom\\chrome.exe',
      envBinaries: { chrome: 'C:\\env\\chrome.exe' },
    });
    expect(spec.chromeOptions!.binary).toBe('C:\\custom\\chrome.exe');
  });

  it('uses --browser-binary for edge and firefox', () => {
    const edgeSpec = buildDriverSpec({ browserName: 'edge', headed: true, browserBinary: '/opt/edge' });
    expect(edgeSpec.edgeOptions!.binary).toBe('/opt/edge');
    const ffSpec = buildDriverSpec({ browserName: 'firefox', headed: true, browserBinary: '/opt/ff' });
    expect(ffSpec.firefoxOptions!.binary).toBe('/opt/ff');
  });

  it('falls back to env binary when --browser-binary absent', () => {
    const spec = buildDriverSpec({ browserName: 'firefox', headed: true, envBinaries: { firefox: '/env/ff' } });
    expect(spec.firefoxOptions!.binary).toBe('/env/ff');
  });

  it('propagates --driver-binary into the spec', () => {
    const spec = buildDriverSpec({ browserName: 'chrome', headed: true, driverBinary: '/opt/chromedriver' });
    expect(spec.driverBinary).toBe('/opt/chromedriver');
  });

  it('omits driverBinary when not provided', () => {
    expect(buildDriverSpec(base).driverBinary).toBeUndefined();
  });

  // v0.10 batch 5: safari.

  it('maps safari to safari without headless args', () => {
    const spec = buildDriverSpec({ browserName: 'safari', headed: false });
    expect(spec.seleniumBrowserName).toBe('safari');
    expect(spec.chromeOptions).toBeUndefined();
    expect(spec.edgeOptions).toBeUndefined();
    expect(spec.firefoxOptions).toBeUndefined();
  });

  it('uses --browser-binary for safari', () => {
    const spec = buildDriverSpec({ browserName: 'safari', headed: true, browserBinary: '/usr/bin/safaridriver' });
    expect(spec.seleniumBrowserName).toBe('safari');
  });
});
