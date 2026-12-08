import { routePath, pathSegments } from '../catalog/paths.mjs';
import { preloadOptions } from './plan.mjs';

/**
 * Catalogue frontier preload.
 *
 * The cataloger expands groups in the catalogue tree.  A submission is one
 * preload batch covering the whole frontier they can see at that moment:
 *
 *   - a collapsed group (expansion depth 0) contributes only its own entry;
 *   - an expanded group with depth d contributes its entry plus every route
 *     down to the d-th revealed layer;
 *   - the expansion snapshot is frozen into the batch, so collapsing the
 *     groups afterwards never changes the batch's adjudicated scope;
 *   - after the batch settles each group is either fully prepared or blocked
 *     by a page-budget skip or a failed read; the corridor below turns that
 *     verdict into the continuation boundary the reading desk enforces.
 */

export class FrontierCorridorError extends Error {
  constructor(message, code = 'FRONTIER_CORRIDOR_DENIED') {
    super(message);
    this.name = 'FrontierCorridorError';
    this.code = code;
  }
}

function positiveDepth(value, path) {
  const depth = value === undefined || value === null ? 1 : Number(value);
  if (!Number.isSafeInteger(depth) || depth < 1) {
    throw new Error('Invalid expansion layer for ' + path);
  }
  return depth;
}

/**
 * Normalise every supported expansion description into `{ path, depth }`
 * records.  Accepted shapes:
 *   - an ExpansionState (or anything with `entries()`);
 *   - a Map<path, depth>;
 *   - an array of paths (depth 1) or `[path, depth]` / `{ path, depth }`;
 *   - a plain object `{ [path]: depth }`.
 * Paths are not validated against the tree here; `frontierBlocks` does that.
 */
export function normalizeExpansions(input) {
  if (input == null) return [];
  let entries;
  if (input instanceof ExpansionState) {
    entries = input.entries();
  } else if (input instanceof Map) {
    entries = [...input.entries()];
  } else if (Array.isArray(input)) {
    entries = input.map(item => {
      if (Array.isArray(item)) return [item[0], item[1]];
      if (item && typeof item === 'object') return [item.path, item.depth];
      return [item, 1];
    });
  } else if (typeof input === 'object') {
    entries = typeof input.entries === 'function' ? input.entries() : Object.entries(input);
  } else {
    throw new Error('Invalid catalogue expansion state');
  }
  const layers = new Map();
  for (const [rawPath, rawDepth] of entries) {
    const path = routePath(rawPath);
    layers.set(path, positiveDepth(rawDepth, path));
  }
  return [...layers.entries()].map(([path, depth]) => ({ path, depth }));
}

/**
 * Mutable expansion state for one catalogue tree.  Depth is the number of
 * layers revealed below a group: 0 (absent) means collapsed, 1 is the direct
 * children layer, 2 also reveals grandchildren, and so on.
 */
export class ExpansionState {
  constructor(tree = null, initial = null) {
    this.tree = tree;
    this.layers = new Map();
    if (initial != null) this.replace(initial);
  }

  depthOf(path) {
    return this.layers.get(routePath(path)) ?? 0;
  }

  isExpanded(path) {
    return this.depthOf(path) > 0;
  }

  /** Record an exact expansion depth (at least one revealed layer). */
  expand(path, depth = 1) {
    const key = routePath(path);
    if (this.tree && this.tree.children(key).length === 0) {
      throw new Error('Expanded route is not a catalogue group: ' + key);
    }
    this.layers.set(key, positiveDepth(depth, key));
    return this;
  }

  /** Reveal exactly the direct-children layer of a group. */
  expandOne(path) {
    return this.expand(path, 1);
  }

  /** Reveal one more layer beneath a group; returns the new depth. */
  deepen(path, by = 1) {
    const key = routePath(path);
    const next = (this.layers.get(key) ?? 0) + by;
    this.layers.set(key, next);
    return next;
  }

  collapse(path) {
    this.layers.delete(routePath(path));
    return this;
  }

  collapseAll() {
    this.layers.clear();
    return this;
  }

  /** Tree-toggle behaviour: collapsed -> one layer, expanded -> collapsed. */
  toggle(path) {
    const key = routePath(path);
    if (this.layers.has(key)) {
      this.layers.delete(key);
      return false;
    }
    this.layers.set(key, 1);
    return true;
  }

  entries() {
    return [...this.layers.entries()].map(([path, depth]) => ({ path, depth }));
  }

  replace(input) {
    this.layers.clear();
    for (const record of normalizeExpansions(input)) this.layers.set(record.path, record.depth);
    return this;
  }

  /** Frozen snapshot ordered in catalogue (depth-first reading) order. */
  snapshot() {
    const records = normalizeExpansions(this.entries());
    return orderRecords(this.tree, records);
  }

  get size() {
    return this.layers.size;
  }
}

// Aliases for callers that prefer the frontier vocabulary.
export const FrontierExpansion = ExpansionState;
export const ExpansionMap = ExpansionState;
export const CatalogueExpansion = ExpansionState;

function orderRecords(tree, records) {
  if (!tree) return Object.freeze(records.map(record => Object.freeze({ ...record })));
  const order = new Map(tree.subtree('/').map((route, index) => [route.path, index]));
  return Object.freeze([...records]
    .sort((a, b) => (order.get(a.path) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(b.path) ?? Number.MAX_SAFE_INTEGER) || a.path.localeCompare(b.path))
    .map(record => Object.freeze({ ...record })));
}

/** Maximum relative layer depth available beneath a group. */
export function groupMaxDepth(tree, groupPath) {
  const base = pathSegments(groupPath).length;
  let max = 0;
  for (const route of tree.subtree(groupPath)) {
    max = Math.max(max, pathSegments(route.path).length - base);
  }
  return max;
}

/**
 * Build the ordered group blocks that make up the frontier scope.
 *
 * Every branch route (a group) in the catalogue appears exactly once, in
 * depth-first reading order.  Each block lists the routes its submission scope
 * covers: the group entry always, and descendants at relative layers
 * 1..depth when the group was expanded to `depth`.
 */
export function frontierBlocks(tree, expansions) {
  const records = orderRecords(tree, normalizeExpansions(expansions));
  const depthByPath = new Map(records.map(record => [record.path, record.depth]));
  const allRoutes = tree.subtree('/');
  const groups = allRoutes.filter(route => tree.children(route.path).length > 0);
  const known = new Set(groups.map(route => route.path));
  for (const record of records) {
    if (!known.has(record.path)) {
      throw new Error('Expanded route is not a catalogue group: ' + record.path);
    }
  }
  return Object.freeze(groups.map(group => {
    const baseDepth = pathSegments(group.path).length;
    const depth = depthByPath.get(group.path) ?? 0;
    const routes = tree.subtree(group.path)
      .map(route => ({ route, layer: pathSegments(route.path).length - baseDepth }))
      .filter(({ layer }) => layer === 0 || (depth > 0 && layer <= depth))
      .map(({ route, layer }) => Object.freeze({
        path: route.path,
        title: route.title,
        entry: route.entry,
        layer,
      }));
    return Object.freeze({
      path: group.path,
      title: group.title,
      entry: group.entry,
      depth,
      expanded: depth > 0,
      maxDepth: groupMaxDepth(tree, group.path),
      routes: Object.freeze(routes),
    });
  }));
}

/**
 * Plan one frontier preload.  Row classification mirrors `planChildren`:
 * already-resident entries are skipped, cold closures over the per-page byte
 * budget are skipped as `page-limit`, everything else becomes a job.  Routes
 * shared by overlapping blocks (a revealed child group is also a block root)
 * are scheduled once globally while each group block keeps its own scope.
 */
export function planFrontier(manifest, loader, expansions, options = {}) {
  const settings = preloadOptions(options);
  const blocks = frontierBlocks(manifest.tree, expansions);
  const planned = new Map(); // path -> global row
  const jobs = [];
  const skipped = [];
  const groupPlans = [];

  for (const block of blocks) {
    const groupJobs = [];
    const groupSkipped = [];
    const routeViews = [];
    for (const route of block.routes) {
      const footprint = manifest.graph.footprint(route.entry, loader.resident);
      const state = loader.state(route.entry);
      const row = {
        path: route.path,
        title: route.title,
        entry: route.entry,
        bytes: footprint.bytes,
        missing: footprint.missing,
        state,
        group: block.path,
        layer: route.layer,
      };
      let disposition;
      if (state === 'ready') {
        disposition = 'resident';
        groupSkipped.push({ ...row, reason: 'resident' });
        if (!planned.has(row.path)) {
          planned.set(row.path, row);
          skipped.push({ ...row, reason: 'resident' });
        }
      } else if (footprint.bytes > settings.perPage) {
        disposition = 'page-limit';
        groupSkipped.push({ ...row, reason: 'page-limit' });
        if (!planned.has(row.path)) {
          planned.set(row.path, row);
          skipped.push({ ...row, reason: 'page-limit' });
        }
      } else {
        disposition = 'job';
        groupJobs.push(row);
        if (!planned.has(row.path)) {
          planned.set(row.path, row);
          jobs.push(row);
        }
      }
      routeViews.push({ ...route, disposition });
    }
    groupPlans.push(Object.freeze({
      path: block.path,
      title: block.title,
      entry: block.entry,
      depth: block.depth,
      expanded: block.expanded,
      maxDepth: block.maxDepth,
      routes: Object.freeze(routeViews),
      jobs: Object.freeze(groupJobs),
      skipped: Object.freeze(groupSkipped),
    }));
  }

  const distinct = [...new Set(jobs.flatMap(job => job.missing))];
  return {
    kind: 'frontier',
    prefix: '/',
    settings,
    expansions: orderRecords(manifest.tree, normalizeExpansions(expansions)),
    groups: Object.freeze(groupPlans),
    jobs,
    skipped,
    distinct,
    estimate: manifest.graph.weight(distinct),
  };
}

// Plural/verb aliases used by callers that name the operation differently.
export const planFrontierBatch = planFrontier;
export const buildFrontierPlan = planFrontier;
export const frontierPlan = planFrontier;

function outcomeMaps(batch) {
  const outcomes = new Map();
  for (const job of batch.jobs ?? []) {
    outcomes.set(job.path, { outcome: job.status === 'ready' ? 'ready' : job.status,
      status: job.status, error: job.error ?? '' });
  }
  for (const skip of batch.plan?.skipped ?? []) {
    if (!outcomes.has(skip.path)) {
      outcomes.set(skip.path, { outcome: skip.reason, status: skip.reason, error: '' });
    }
  }
  return outcomes;
}

/**
 * Adjudicate a settled frontier batch against its frozen submission scope.
 * A group is fully prepared only when every route in its frozen block was
 * prepared by the batch (a ready job or an already-resident entry).  A
 * `page-limit` skip is the over-budget leaf; a `failed` job is the read
 * failure.  The verdict never reads current loader state, so collapsing the
 * groups or later foreground activity cannot rewrite the batch's judgement.
 */
export function evaluateFrontierBatch(batch) {
  const outcomes = outcomeMaps(batch);
  const groups = (batch.plan?.groups ?? []).map(group => {
    const routes = group.routes.map(route => {
      const recorded = outcomes.get(route.path) ?? { outcome: 'unplanned', status: null, error: '' };
      return {
        path: route.path,
        title: route.title,
        entry: route.entry,
        layer: route.layer,
        outcome: recorded.outcome,
        status: recorded.status,
        error: recorded.error,
      };
    });
    const issues = routes
      .filter(route => route.outcome === 'page-limit' || route.outcome === 'failed')
      .map(route => ({
        path: route.path,
        title: route.title,
        entry: route.entry,
        layer: route.layer,
        kind: route.outcome === 'page-limit' ? 'budget' : 'failed',
        detail: route.outcome === 'page-limit'
          ? 'Cold closure exceeds the per-page byte limit'
          : (route.error || 'Reading the module failed'),
      }));
    const complete = issues.length === 0 && routes.every(route =>
      route.outcome === 'ready' || route.outcome === 'resident');
    return {
      path: group.path,
      title: group.title,
      entry: group.entry,
      depth: group.depth ?? 0,
      expanded: group.expanded ?? (group.depth ?? 0) > 0,
      complete,
      routeCount: routes.length,
      preparedCount: routes.filter(route =>
        route.outcome === 'ready' || route.outcome === 'resident').length,
      issues,
      routes,
    };
  });
  return {
    batchId: batch.id ?? null,
    complete: groups.every(group => group.complete),
    groups,
    readyGroups: groups.filter(group => group.complete),
    incompleteGroups: groups.filter(group => !group.complete),
  };
}

export const assessFrontier = evaluateFrontierBatch;
export const summarizeFrontierGroups = evaluateFrontierBatch;

/**
 * The continuation corridor for one settled frontier batch.
 *
 * When every group is prepared the corridor is open.  When an expanded group
 * has an over-budget leaf or a failed read, `restricted` is true and the
 * corridor names `limit`: the first group in catalogue reading order that is
 * genuinely fully prepared.  The gate refuses to start a cold load for an
 * unprepared route inside an incomplete group — the cataloger cannot jump
 * back into that group and re-cold-load the leaf the batch already failed
 * to prepare.  Routes the batch did prepare stay warm and remain open.
 */
export class FrontierCorridor {
  constructor(batch, evaluation = evaluateFrontierBatch(batch)) {
    this.batch = batch;
    this.batchId = batch.id ?? null;
    this.evaluation = evaluation;
    this.groups = evaluation.groups;
    this.restricted = evaluation.incompleteGroups.length > 0;
    this.firstReady = this.groups.find(group => group.complete) ?? null;
    this.firstBlocked = this.groups.find(group => !group.complete) ?? null;
    // The spec's boundary exists only while some group is not fully ready.
    this.limit = this.restricted ? this.firstReady : null;
    this.released = false;
  }

  /** The frozen group block that claims a route (first block in scope order). */
  cellForPath(path) {
    const key = routePath(path);
    return this.groups.find(group => group.routes.some(route => route.path === key)) ?? null;
  }

  routeRecord(path) {
    const key = routePath(path);
    for (const group of this.groups) {
      const route = group.routes.find(item => item.path === key);
      if (route) return { group, route };
    }
    return null;
  }

  /**
   * Decide whether continuing to `path` is allowed from this batch corridor.
   * Returns `{ allowed, reason, code, ... }`; use `assertOpen` for a throwing
   * guard.
   */
  check(path) {
    if (this.released) return { allowed: true, reason: 'released' };
    const key = routePath(path);
    const found = this.routeRecord(key);
    if (!found) return { allowed: true, reason: 'outside-frontier' };
    const { group, route } = found;
    const warm = route.outcome === 'ready' || route.outcome === 'resident';
    if (group.complete) {
      return { allowed: true, reason: warm ? 'batch-prepared' : 'complete-group', group, route };
    }
    if (warm) {
      // The group is incomplete because of another leaf; this entry itself is
      // warm, so opening it cannot trigger the forbidden cold load.
      return { allowed: true, reason: 'warm-entry', group, route };
    }
    const issue = group.issues.find(item => item.path === key) ?? group.issues[0] ?? null;
    const cause = issue?.kind === 'budget'
      ? 'a leaf exceeds the per-page budget'
      : issue?.kind === 'failed'
        ? 'a leaf failed to read'
        : 'the group is not fully prepared';
    const limitText = this.limit
      ? ' Continue only as far as the first fully prepared group, ' +
        this.limit.title + ' (' + this.limit.path + ').'
      : ' No group in this batch is fully prepared.';
    return {
      allowed: false,
      code: 'FRONTIER_GROUP_INCOMPLETE',
      reason: 'incomplete-group',
      message: 'Batch ' + this.batchId + ' frontier group ' + group.title +
        ' (' + group.path + ') is not fully prepared: ' + cause + '.' + limitText +
        ' The incomplete group cannot be reopened for another cold load from this batch.',
      group,
      route,
      issue,
      limit: this.limit ? { path: this.limit.path, title: this.limit.title } : null,
    };
  }

  canOpen(path) {
    return this.check(path).allowed;
  }

  assertOpen(path) {
    const verdict = this.check(path);
    if (!verdict.allowed) throw new FrontierCorridorError(verdict.message, verdict.code);
    return verdict;
  }

  /** Recommended continuation landing: the boundary ready group's entry. */
  continuationPath() {
    return this.limit ? this.limit.path : null;
  }

  /** Operator acknowledgement that lifts the corridor guard. */
  release() {
    this.released = true;
    return this;
  }

  toJSON() {
    return {
      batchId: this.batchId,
      restricted: this.restricted,
      released: this.released,
      limit: this.limit ? { path: this.limit.path, title: this.limit.title } : null,
      firstReady: this.firstReady ? { path: this.firstReady.path, title: this.firstReady.title } : null,
      firstBlocked: this.firstBlocked ? { path: this.firstBlocked.path, title: this.firstBlocked.title } : null,
      groups: this.groups.map(group => ({
        path: group.path,
        title: group.title,
        depth: group.depth,
        complete: group.complete,
        routeCount: group.routeCount,
        preparedCount: group.preparedCount,
        issues: group.issues,
      })),
      blocked: this.groups.filter(group => !group.complete).map(group => ({
        path: group.path, title: group.title, issues: group.issues,
      })),
      continuationPath: this.continuationPath(),
    };
  }
}

export function frontierCorridor(batch, evaluation) {
  return new FrontierCorridor(batch, evaluation);
}

export const ReadingCorridor = FrontierCorridor;
export const ContinuationCorridor = FrontierCorridor;
export const FrontierGate = FrontierCorridor;
export const FrontierCorridorGuard = FrontierCorridor;
export const CorridorGuard = FrontierCorridor;
export const FrontierGuard = FrontierCorridor;
export const FrontierGuardError = FrontierCorridorError;
export const createCorridor = frontierCorridor;
export const readingCorridor = frontierCorridor;
export const createFrontierCorridor = frontierCorridor;
export const makeFrontierCorridor = frontierCorridor;
