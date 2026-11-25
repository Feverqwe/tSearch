import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';

import {type BrowserContext, chromium} from '@playwright/test';
import {build} from 'esbuild';

import {extensionDir} from '../../builder/paths.ts';
import {decodeTrackerResponse} from '../../src/tools/decodeTrackerResponse.ts';
import {requiresTrackerVerification} from '../../src/tools/errors.ts';
import type {TrackerRequestOptions, TrackerResponse} from '../../src/tools/exKitRequest.ts';
import type FrameWorker from '../../src/tools/frameWorker.ts';
import getTrackerCodeMeta from '../../src/tools/getTrackerCodeMeta.ts';
import type {TrackerResult} from '../../src/tools/trackerWorker.ts';
import {BridgeConnectionError, connectLiveBridge} from '../bridge/live.cjs';

import catalogue from '../../src/trackers.json' with {type: 'json'};

type Meta = ReturnType<typeof getTrackerCodeMeta>;
type Outcome = {
  status: 'pass' | 'failure' | 'auth' | 'protection' | 'network' | 'unavailable' | 'no fixture';
  detail: string;
};
type Fixture = {file: string; count: number};
type Probe = {label: string; query: string; empty: boolean; fixture?: Fixture};

declare global {
  var TrackerCheckFrame: {default: typeof FrameWorker};
  var trackerCheckRequest: (request: TrackerRequestOptions) => Promise<TrackerResponse>;
}

const positiveQueries: Record<string, string> = {
  booktracker: 'Пушкин',
  kinozal: 'Матрица',
  nnmclub: 'Матрица',
  piratebit: 'Linux',
  rgfootball: 'Барселона',
  rutor: 'Ubuntu',
  rutracker: 'Ubuntu',
  tapochek: 'Герои',
  thepiratebay: 'Ubuntu',
};
const emptyQuery = 'сиреневые фонари под ледником';
const fixtures: Record<string, [Fixture, Fixture?]> = {
  rutor: [
    {file: 'rutor.html', count: 2},
    {file: 'rutor-empty.html', count: 0},
  ],
  rutracker: [
    {file: 'rutracker.html', count: 1},
    {file: 'rutracker-empty.html', count: 0},
  ],
};

async function main() {
  const {values, positionals} = parseArgs({
    allowPositionals: true,
    options: {
      help: {type: 'boolean'},
      fixtures: {type: 'boolean'},
      origins: {type: 'boolean'},
      context: {type: 'string'},
    },
  });
  if (values.help) {
    console.log(
      'Usage: npm run check:trackers -- [--fixtures | --context extension|tab] [tracker ...]',
    );
    return;
  }
  const override = values.context;
  if (override !== undefined && override !== 'extension' && override !== 'tab') {
    throw new Error('--context must be extension or tab');
  }
  const ids = positionals.length ? [...new Set(positionals)] : Object.keys(catalogue);
  for (const id of ids) {
    if (!Object.hasOwn(catalogue, id)) throw new Error(`Unknown built-in tracker: ${id}`);
  }
  const trackers = await Promise.all(
    ids.map(async (id) => {
      const source = new URL(`../../src/trackers/${id}.ts`, import.meta.url);
      return {id, meta: getTrackerCodeMeta(await readFile(source, 'utf8'))};
    }),
  );
  if (values.origins) {
    const origins = trackers.flatMap(({meta}) =>
      meta.connect.map((pattern) => new URL(pattern.replace(/^\*:\/\//, 'https://')).origin),
    );
    console.log([...new Set(origins)].join('\n'));
    return;
  }

  const {outputFiles} = await build({
    entryPoints: [new URL('../../src/tools/frameWorker.ts', import.meta.url).pathname],
    bundle: true,
    write: false,
    globalName: 'TrackerCheckFrame',
    format: 'iife',
  });
  const profile = await mkdtemp(path.join(tmpdir(), 'tsearch-tracker-check-'));
  let browser: BrowserContext | undefined;
  try {
    browser = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
    });
    // Only the live Bridge makes external requests. The parser runs in a disposable profile.
    await browser.route(/^https?:\/\//, (route) => route.abort());
    const serviceWorker =
      browser.serviceWorkers()[0] ?? (await browser.waitForEvent('serviceworker'));
    const home = await serviceWorker.evaluate(() => chrome.runtime.getURL('index.html#/history'));
    const bridge = connectLiveBridge();
    let failed = false;
    for (const {id, meta} of trackers) {
      const context = override ?? (meta.requestMode === 'tab' ? 'tab' : 'extension');
      const outcomes = await checkTracker(
        browser,
        home,
        outputFiles[0].text,
        id,
        meta,
        (request) =>
          bridge.fetch(request.url, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            credentials: request.credentials,
            requestContext: context,
          }),
        values.fixtures === true,
      );
      console.log(
        `${id}: ${outcomes.map(({probe, status, detail}) => `${probe} ${status} (${detail})`).join(', ')}`,
      );
      failed ||= outcomes.some(({status}) => status === 'failure');
    }
    if (failed) process.exitCode = 1;
  } finally {
    await browser?.close();
    await rm(profile, {recursive: true, force: true});
  }
}

async function checkTracker(
  browser: BrowserContext,
  home: string,
  driver: string,
  id: string,
  meta: Meta,
  fetchLive: (request: TrackerRequestOptions) => Promise<Response>,
  offline: boolean,
) {
  const page = await browser.newPage();
  const probes: Probe[] = [
    {label: 'results', query: positiveQueries[id], empty: false, fixture: fixtures[id]?.[0]},
    {label: 'empty', query: emptyQuery, empty: true, fixture: fixtures[id]?.[1]},
  ];
  let responseFile: string | undefined;
  let blocked: Outcome | undefined;
  let bridgeError: BridgeConnectionError | undefined;
  try {
    await page.exposeFunction('trackerCheckRequest', async (request: TrackerRequestOptions) => {
      if (responseFile !== undefined) {
        return {
          url: request.url,
          statusCode: 200,
          statusText: 'OK',
          body: responseFile,
          headers: {},
        };
      }
      let response: Response;
      try {
        response = await fetchLive(request);
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (error instanceof BridgeConnectionError) {
          bridgeError = error;
        } else if (error instanceof TypeError) {
          // Bridge constructs a Request locally. Browser fetch errors cross the bridge as Error.
          blocked = {status: 'failure', detail: 'invalid tracker request'};
        } else if (/Chrome profile|Bridge configuration|cannot access contents/i.test(message)) {
          blocked = {
            status: 'unavailable',
            detail: 'check Bridge permissions or open the site tab',
          };
        } else {
          blocked = {status: 'network', detail: 'Chrome did not receive a response'};
        }
        throw error;
      }
      blocked = classifyHttp(response);
      if (blocked) throw new Error(blocked.detail);
      return decodeTrackerResponse(response, await response.arrayBuffer(), request.charset);
    });
    await page.goto(home);
    await page.evaluate(driver + '\nglobalThis.TrackerCheckFrame = TrackerCheckFrame;');

    const outcomes: (Outcome & {probe: string})[] = [];
    for (const {label, query, empty, fixture} of probes) {
      let outcome: Outcome;
      blocked = undefined;
      responseFile = undefined;
      if (offline && !fixture) {
        outcome = {status: 'no fixture', detail: 'live check required'};
      } else if (!query) {
        outcome = {status: 'failure', detail: 'missing control query'};
      } else {
        if (offline && fixture) {
          responseFile = await readFile(
            new URL(`../browser/fixtures/trackers/${fixture.file}`, import.meta.url),
            'utf8',
          );
        }
        const result = await page.evaluate(
          async ({id, requires, query}) => {
            const frame = new TrackerCheckFrame.default(id, {request: trackerCheckRequest});
            try {
              await frame.callFn('init', [{path: `trackers/${id}.js`}, requires, {}]);
              const response = await frame.callFn<TrackerResult>('events.search', [{query}]);
              if (!response?.success || !Array.isArray(response.results))
                return {error: 'invalid result'};
              if (response.results.some((item) => !item?.title?.trim() || !item.url?.trim())) {
                return {error: 'invalid result rows'};
              }
              return {count: response.results.length};
            } catch (error) {
              const code =
                error && typeof error === 'object' && 'code' in error ? error.code : null;
              if (code === 'AUTH_REQUIRED') return {error: 'auth'};
              if (code === 'TRACKER_PARSE_ERROR') return {error: 'unexpected search response'};
              return {error: 'tracker could not complete search'};
            } finally {
              frame.destroy();
            }
          },
          {id, requires: meta.require ?? [], query},
        );

        if (bridgeError) throw bridgeError;
        if (blocked) outcome = blocked;
        else if (result.error === 'auth') outcome = {status: 'auth', detail: 'sign in'};
        else if (result.count === undefined) outcome = {status: 'failure', detail: result.error};
        else {
          const matches =
            offline && fixture ? result.count === fixture.count : empty === (result.count === 0);
          outcome = {status: matches ? 'pass' : 'failure', detail: `${result.count} results`};
        }
      }
      outcomes.push({probe: label, ...outcome});
    }
    return outcomes;
  } finally {
    await page.close();
  }
}

function classifyHttp(response: Response): Outcome | undefined {
  if (requiresTrackerVerification(response.headers)) {
    return {status: 'protection', detail: 'Cloudflare verification required'};
  }
  const detail = `HTTP ${response.status}`;
  if (response.status === 401) return {status: 'auth', detail};
  if (response.status === 429) return {status: 'protection', detail};
  if (response.status === 403 || response.status === 451) return {status: 'unavailable', detail};
  if (response.status >= 500 || response.status === 0) return {status: 'network', detail};
  if (!response.ok) return {status: 'failure', detail};
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
});
