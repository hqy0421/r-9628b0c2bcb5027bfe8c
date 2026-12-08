import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ArchiveManifest } from '../catalog/manifest.mjs';
import { ArchiveLoader } from '../navigation/loader.mjs';
import { PreloadDesk, FrontierDesk } from '../scheduling/batches.mjs';
import {
  ExpansionState,
  planFrontier,
  frontierCorridor,
  FrontierCorridorError,
  normalizeExpansions,
  FrontierCorridor,
  FrontierGuard,
} from '../scheduling/frontier.mjs';
import * as catalogueFrontierShim from '../scheduling/catalogue-frontier.mjs';
import * as corridorShim from '../scheduling/frontier-corridor.mjs';

const root = new URL('../', import.meta.url);
const loadJSON = async file => JSON.parse(await readFile(new URL(file, root)));
const document = await loadJSON('build/manifest.json');
const manifest = new ArchiveManifest(document);
const moduleFor = async id => import(new URL('build/chunks/' + manifest.graph.asset(id).file, root));
const loopback = 'http://127.0.0.1:4172/runs/sample/chunks/';

function makeLoader({ fail = [], beforeLoad = [] } = {}) {
  const loader = new ArchiveLoader(manifest, loopback, url => {
    const id = manifest.assetForResource(url, loopback).id;
    if (fail.includes(id)) return Promise.reject(new Error(id + ' is unavailable'));
    return moduleFor(id);
  });
  return { loader, async warm() {
    for (const entry of beforeLoad) await loader.load(entry, 'warm');
  } };
}

test('empty expansion preloads only every group entry, in catalogue order', () => {
  const { loader } = makeLoader();
  const plan = planFrontier(manifest, loader, new ExpansionState(manifest.tree), { lanes: 2 });
  assert.equal(plan.kind, 'frontier');
  assert.deepEqual(plan.groups.map(group => group.path),
    ['/', '/survey', '/survey/transects', '/sources', '/sources/folios']);
  for (const group of plan.groups) {
    assert.deepEqual(group.routes.map(route => route.path), [group.path]);
  }
  assert.deepEqual(plan.jobs.map(job => job.path),
    ['/', '/survey', '/survey/transects', '/sources', '/sources/folios']);
  assert.equal(plan.skipped.length, 0);
});

test('expanded groups read to the layer recorded at expansion time', () => {
  const { loader } = makeLoader();
  const state = new ExpansionState(manifest.tree);
  state.toggle('/survey'); // depth 1: direct children
  let plan = planFrontier(manifest, loader, state.snapshot());
  const survey = plan.groups.find(group => group.path === '/survey');
  assert.equal(survey.depth, 1);
  assert.deepEqual(survey.routes.map(route => route.path),
    ['/survey', '/survey/transects', '/survey/levels', '/survey/bearings']);
  // Collapsed groups still contribute only their entry.
  assert.deepEqual(plan.groups.find(group => group.path === '/sources').routes.map(r => r.path),
    ['/sources']);
  // Overlapping block roots are scheduled once globally.
  assert.deepEqual(plan.jobs.map(job => job.path),
    ['/', '/survey', '/survey/transects', '/survey/levels', '/survey/bearings', '/sources', '/sources/folios']);

  // Expanding the nested group adds its own layer in the same snapshot.
  state.toggle('/survey/transects');
  plan = planFrontier(manifest, loader, state.snapshot());
  const transects = plan.groups.find(group => group.path === '/survey/transects');
  assert.deepEqual(transects.routes.map(route => route.path),
    ['/survey/transects', '/survey/transects/peg-book', '/survey/transects/traverse-review']);
  assert(plan.jobs.some(job => job.path === '/survey/transects/peg-book'));
  assert(plan.jobs.some(job => job.path === '/survey/transects/traverse-review'));

  // Deepening the survey group to layer 2 reaches the grandchildren directly.
  state.expand('/survey', 2);
  plan = planFrontier(manifest, loader, state.snapshot());
  const deepSurvey = plan.groups.find(group => group.path === '/survey');
  assert.deepEqual(deepSurvey.routes.map(route => route.path), [
    '/survey',
    '/survey/transects',
    '/survey/transects/peg-book',
    '/survey/transects/traverse-review',
    '/survey/levels',
    '/survey/bearings',
  ]);
});

test('expansion descriptions accept maps, objects, arrays and state', () => {
  assert.deepEqual(normalizeExpansions(['/survey', { path: '/sources', depth: 2 }])
    .map(record => [record.path, record.depth]),
  [['/survey', 1], ['/sources', 2]]);
  assert.deepEqual(normalizeExpansions({ '/sources': 1, '/survey': 1 })
    .map(record => record.path).sort(), ['/sources', '/survey']);
  const state = new ExpansionState(manifest.tree, [['/sources', 1]]);
  assert.deepEqual(state.snapshot().map(record => record.path), ['/sources']);
  assert.throws(() => new ExpansionState(manifest.tree).expand('/survey/levels'),
    /not a catalogue group/);
  assert.throws(() => normalizeExpansions([{ path: '/survey', depth: 0 }]), /Invalid expansion layer/);
});

test('one frontier submit freezes its scope; later collapse and re-expand do not rewrite it', async () => {
  const { loader } = makeLoader();
  const desk = new FrontierDesk(manifest, loader, () => {});
  desk.expandGroup('/survey', 1);
  desk.expandGroup('/sources', 1);
  const snapshot = desk.expansions.snapshot().map(record => ({ ...record }));
  const result = await desk.submitCurrentFrontier({ lanes: 2 });

  assert.equal(result.kind, 'frontier');
  assert.equal(desk.history.length, 1);
  assert.deepEqual(result.snapshot.map(record => record.path), ['/survey', '/sources']);
  // Submission collapses every group; the batch keeps the captured scope.
  assert.equal(desk.expansions.size, 0);
  const batch = desk.history[0];
  assert.deepEqual(batch.plan.expansions.map(record => record.path), ['/survey', '/sources']);
  assert.deepEqual(batch.plan.expansions.map(record => record.depth), [1, 1]);
  assert.equal(batch.jobs.length, 9);
  assert.equal(result.counts.ready, 9);
  assert.equal(result.frontier.complete, true);
  assert.equal(result.corridor.restricted, false);
  assert.equal(result.corridor.canOpen('/sources/citations'), true);

  // After collapse the live preview is entry-only again, but the old batch
  // is still judged by its submission-time scope.
  const collapsedPreview = desk.frontierPlan({ lanes: 2 });
  assert.equal(collapsedPreview.groups.find(g => g.path === '/sources').routes.length, 1);
  desk.expandGroup('/survey', 3);
  assert.deepEqual(batch.plan.expansions.map(record => record.depth), [1, 1]);
  const verdict = desk.describe(batch).frontier.groups.find(g => g.path === '/survey');
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.issues, []);
});

test('a budget-over-leaf makes the group incomplete and bounds continuation to the first ready group', async () => {
  const rig = makeLoader({ beforeLoad: ['survey', 'sources'] });
  await rig.warm();
  const desk = new PreloadDesk(manifest, rig.loader, () => {});
  const expansions = [{ path: '/survey', depth: 1 }, { path: '/sources', depth: 1 }];
  const dto = await desk.submitFrontier(expansions, { lanes: 1, perPage: 1600 });
  assert.equal(dto.kind, 'frontier');
  const batch = desk.history[0];

  const bearingsSkip = batch.plan.skipped.find(row => row.path === '/survey/bearings');
  assert.equal(bearingsSkip.reason, 'page-limit');
  assert.equal(batch.jobs.some(job => job.path === '/survey/levels'), true);

  const corridor = desk.corridor(batch);
  assert.equal(corridor.restricted, true);
  assert.equal(corridor.limit.path, '/');
  const surveyGroup = corridor.groups.find(group => group.path === '/survey');
  assert.equal(surveyGroup.complete, false);
  assert.deepEqual(surveyGroup.issues.map(issue => [issue.path, issue.kind]),
    [['/survey/bearings', 'budget']]);
  assert.equal(corridor.groups.find(g => g.path === '/sources').complete, true);

  // The over-budget leaf cannot be jumped back into for a cold load.
  const denied = corridor.check('/survey/bearings');
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, 'FRONTIER_GROUP_INCOMPLETE');
  assert.throws(() => corridor.assertOpen('/survey/bearings'), FrontierCorridorError);
  assert.equal(corridor.canOpen('/'), true);
  assert.equal(corridor.canOpen('/sources/citations'), true);

  // The over-budget leaf is never enqueued, so no loader attempt exists for it.
  const attemptsBefore = rig.loader.inventory().attempts.filter(a => a.entry === 'bearings').length;
  assert.equal(attemptsBefore, 0);
  assert.equal(rig.loader.state('bearings'), 'cold');
});

test('a failed leaf leaves its group incomplete; the corridor blocks re-cold-loading it', async () => {
  const rig = makeLoader({ fail: ['citations'] });
  const desk = new PreloadDesk(manifest, rig.loader, () => {});
  const expansions = [{ path: '/survey', depth: 1 }, { path: '/sources', depth: 1 }];
  const dto = await desk.submitFrontier(expansions, { lanes: 1 });
  const batch = desk.history[0];

  assert.deepEqual(batch.jobs.map(job => job.status),
    ['ready', 'ready', 'ready', 'ready', 'ready', 'ready', 'failed', 'ready', 'ready']);
  const corridor = desk.corridor(batch);
  assert.equal(corridor.restricted, true);
  assert.equal(corridor.firstReady.path, '/');
  const sources = corridor.groups.find(group => group.path === '/sources');
  assert.equal(sources.complete, false);
  assert.deepEqual(sources.issues.map(issue => [issue.path, issue.kind]),
    [['/sources/citations', 'failed']]);

  assert.equal(corridor.canOpen('/sources/citations'), false);
  assert.throws(() => corridor.assertOpen('/sources/citations'), /not fully prepared/);
  // The group entry itself was prepared and stays warm.
  assert.equal(corridor.check('/sources').allowed, true);
  assert.equal(corridor.check('/survey/levels').allowed, true);

  // Mirror the desk navigation chokepoint: the gate runs before loader.load.
  const guardedOpen = async path => {
    corridor.assertOpen(path);
    return rig.loader.load(manifest.tree.get(path).entry, 'read');
  };
  await assert.rejects(guardedOpen('/sources/citations'), /not fully prepared/);
  const citationAttempts = rig.loader.inventory().attempts.filter(a => a.entry === 'citations');
  assert.equal(citationAttempts.length, 1); // only the batch's failed attempt
  assert.equal(citationAttempts[0].status, 'failed');

  await guardedOpen('/survey/levels');
  assert.equal(rig.loader.inventory().attempts.filter(a => a.entry === 'levels').length, 1);
  assert.equal(rig.loader.state('citations'), 'cold');

  // The corridor DTO carries the boundary for the workbench report.
  const json = corridor.toJSON();
  assert.equal(json.restricted, true);
  assert.equal(json.limit.path, '/');
  assert.deepEqual(json.blocked.map(group => group.path), ['/sources']);
});

test('corridor boundary follows catalogue order for arbitrary verdict patterns', () => {
  const synthetic = {
    id: 7,
    jobs: [
      { path: '/a', status: 'ready' },
      { path: '/b', status: 'ready' },
      { path: '/b/bad-leaf', status: 'failed', error: 'boom' },
      { path: '/c', status: 'ready' },
    ],
    skipped: [],
    plan: {
      groups: [
        { path: '/a', title: 'A', depth: 0, routes: [{ path: '/a', title: 'A', entry: 'a', layer: 0 }] },
        { path: '/b', title: 'B', depth: 1, routes: [
          { path: '/b', title: 'B', entry: 'b', layer: 0 },
          { path: '/b/bad-leaf', title: 'Bad', entry: 'bad', layer: 1 }] },
        { path: '/c', title: 'C', depth: 0, routes: [{ path: '/c', title: 'C', entry: 'c', layer: 0 }] },
      ],
    },
  };
  const corridor = frontierCorridor(synthetic);
  assert.equal(corridor.restricted, true);
  assert.equal(corridor.limit.path, '/a');
  assert.equal(corridor.check('/b/bad-leaf').allowed, false);
  assert.equal(corridor.check('/b').allowed, true); // warm group entry
  assert.equal(corridor.check('/c').allowed, true); // batch-prepared later group
  assert.equal(corridor.continuationPath(), '/a');
  corridor.release();
  assert.equal(corridor.check('/b/bad-leaf').allowed, true);

  const allReady = frontierCorridor({
    id: 8,
    jobs: [{ path: '/a', status: 'ready' }],
    skipped: [],
    plan: { groups: [{ path: '/a', title: 'A', depth: 0, routes: [{ path: '/a', title: 'A', entry: 'a', layer: 0 }] }] },
  });
  assert.equal(allReady.restricted, false);
  assert.equal(allReady.limit, null);
  assert.equal(allReady.check('/a').allowed, true);
});

test('the legacy single-branch submit still produces a children batch', async () => {
  const { loader } = makeLoader();
  const desk = new PreloadDesk(manifest, loader, () => {});
  const dto = await desk.submit('/survey', { lanes: 2 });
  assert.equal(dto.kind, 'children');
  assert.equal(dto.prefix, '/survey');
  assert.equal(dto.counts.ready, 3);
  assert.equal(desk.history[0].kind, 'children');
});

test('compatibility aliases, shim modules and Desk state shortcuts resolve', () => {
  assert.equal(FrontierGuard, FrontierCorridor);
  for (const shim of [catalogueFrontierShim, corridorShim]) {
    assert.equal(typeof shim.ExpansionState, 'function');
    assert.equal(typeof shim.planFrontier, 'function');
    assert.equal(typeof shim.frontierCorridor, 'function');
    assert.equal(shim.FrontierCorridorError, FrontierCorridorError);
  }
  const { loader } = makeLoader();
  const desk = new FrontierDesk(manifest, loader, () => {});
  assert.equal(desk.expand('/survey', 1), 1);
  assert.equal(desk.toggle('/sources'), true);
  assert.deepEqual(desk.snapshot().map(r => r.path), ['/survey', '/sources']);
  desk.collapse('/survey');
  assert.deepEqual(desk.snapshot().map(r => r.path), ['/sources']);
  desk.expandAll(1);
  assert.equal(desk.expansions.size, 5); // every catalogue group
  desk.collapseAll();
  assert.equal(desk.expansions.size, 0);
});

test('frontier DTO carries the full frozen group verdicts and evaluation', async () => {
  const { loader } = makeLoader();
  const desk = new FrontierDesk(manifest, loader, () => {});
  desk.expandGroup('/survey', 1);
  const dto = await desk.submitCurrentFrontier({ lanes: 2 });
  assert.equal(dto.kind, 'frontier');
  assert.equal(dto.groups.length, 5);
  assert.equal(dto.evaluation.groups.length, 5);
  assert.equal(dto.groups.every(group => group.complete), true);
  assert.equal(dto.corridor.restricted, false);
  assert.equal(dto.frontier.groups.every(group => group.complete), true);
});
