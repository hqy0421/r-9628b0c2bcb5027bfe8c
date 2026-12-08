import { planChildren, summarizeBatch } from './plan.mjs';
import { ImportQueue } from './queue.mjs';
import {
  ExpansionState,
  planFrontier,
  evaluateFrontierBatch,
  frontierCorridor,
} from './frontier.mjs';

export * from './frontier.mjs';

export class PreloadDesk {
  constructor(manifest, loader, changed) {
    this.manifest = manifest;
    this.loader = loader;
    this.changed = changed;
    this.history = [];
    this.current = null;
  }

  preview(path, options) {
    return planChildren(this.manifest, this.loader, path, options);
  }

  previewFrontier(expansions, options) {
    return planFrontier(this.manifest, this.loader, expansions, options);
  }

  async submit(path, options) {
    if (this.current) throw new Error('Another child batch is still importing');
    const plan = this.preview(path, options);
    return this.runPlan(plan, 'children:');
  }

  /**
   * Submit the single catalogue-frontier preload described by `expansions`.
   * The expansion snapshot is frozen inside the plan before any job runs.
   */
  async submitFrontier(expansions, options) {
    if (this.current) throw new Error('Another preload batch is still importing');
    const plan = this.previewFrontier(expansions, options);
    return this.runPlan(plan, 'frontier:');
  }

  async runPlan(plan, reasonPrefix) {
    const batch = {
      id: this.history.length + 1,
      kind: plan.kind ?? 'children',
      plan,
      start: performance.now(),
      finish: null,
      peak: 0,
      jobs: plan.jobs.map(job => ({
        ...job,
        start: null,
        finish: null,
        error: '',
        status: 'waiting',
      })),
    };
    this.current = batch;
    this.history.push(batch);
    const queue = new ImportQueue(
      plan.settings.lanes,
      job => this.loader.load(job.entry, reasonPrefix + batch.id),
      () => this.changed(),
    );
    for (const job of batch.jobs) queue.enqueue(job);
    try {
      batch.peak = await queue.run();
    } finally {
      batch.finish = performance.now();
      this.current = null;
      this.changed();
    }
    return this.describe(batch);
  }

  corridor(batch = this.history.at(-1)) {
    if (!batch) return null;
    return frontierCorridor(batch);
  }

  describe(batch = this.history.at(-1)) {
    if (!batch) return null;
    const report = {
      id: batch.id,
      kind: batch.kind ?? 'children',
      prefix: batch.plan.prefix,
      start: batch.start,
      finish: batch.finish,
      peak: batch.peak,
      estimate: batch.plan.estimate,
      skipped: batch.plan.skipped,
      jobs: batch.jobs.map(job => ({ ...job })),
      ...summarizeBatch(batch),
    };
    if (batch.kind === 'frontier') {
      const evaluation = evaluateFrontierBatch(batch);
      report.expansions = batch.plan.expansions;
      report.frontier = {
        complete: evaluation.complete,
        groups: evaluation.groups.map(group => ({
          path: group.path,
          title: group.title,
          depth: group.depth,
          complete: group.complete,
          routeCount: group.routeCount,
          preparedCount: group.preparedCount,
          issues: group.issues,
        })),
      };
      // Full frozen-group verdicts and the live gate are available on the DTO.
      report.groups = evaluation.groups;
      report.evaluation = evaluation;
      report.corridor = frontierCorridor(batch, evaluation);
    }
    return report;
  }
}

/**
 * A PreloadDesk that owns the cataloger's expand/collapse state for one
 * tree and implements the frontier workflow: expand groups, submit one
 * batch for the seen frontier, then collapse every group while the batch
 * keeps its submission-time scope.
 */
export class FrontierDesk extends PreloadDesk {
  constructor(manifest, loader, changed) {
    super(manifest, loader, changed);
    this.expansions = new ExpansionState(manifest.tree);
  }

  replaceExpansions(input) {
    this.expansions.replace(input);
    return this.expansions.snapshot();
  }

  toggleGroup(path) {
    return this.expansions.toggle(path);
  }

  expandGroup(path, depth = 1) {
    this.expansions.expand(path, depth);
    return this.expansions.depthOf(path);
  }

  deepenGroup(path) {
    const base = path.split('/').filter(Boolean).length;
    let maxLayer = 0;
    for (const route of this.manifest.tree.subtree(path)) {
      maxLayer = Math.max(maxLayer, route.path.split('/').filter(Boolean).length - base);
    }
    const current = this.expansions.depthOf(path);
    const next = Math.min(maxLayer || 1, current === 0 ? 1 : current + 1);
    this.expansions.expand(path, next);
    return next;
  }

  collapseGroup(path) {
    this.expansions.collapse(path);
  }

  collapseGroups() {
    this.expansions.collapseAll();
  }

  expandAllGroups(depth = 1) {
    for (const route of this.manifest.tree.subtree('/')) {
      if (this.manifest.tree.children(route.path).length > 0) {
        this.expansions.expand(route.path, depth);
      }
    }
    return this.expansions.snapshot();
  }

  /** Live plan for the current expansion state (used by the preview). */
  frontierPlan(options) {
    return this.previewFrontier(this.expansions.snapshot(), options);
  }

  /**
   * Snapshot the current expansion, submit the single frontier batch, and
   * collapse the groups afterwards.  Returns the batch description together
   * with the frozen snapshot and the settled continuation corridor.
   */
  async submitCurrentFrontier(options) {
    const snapshot = this.expansions.snapshot();
    const description = await this.submitFrontier(snapshot, options);
    this.expansions.collapseAll();
    const batch = this.history.at(-1);
    const corridor = this.corridor(batch);
    return { ...description, snapshot, corridor };
  }

  // Short aliases for callers that drive the expansion state directly.
  toggle(path) {
    return this.toggleGroup(path);
  }

  expand(path, depth = 1) {
    return this.expandGroup(path, depth);
  }

  collapse(path) {
    return this.collapseGroup(path);
  }

  collapseAll() {
    return this.collapseGroups();
  }

  expandAll(depth = 1) {
    return this.expandAllGroups(depth);
  }

  snapshot() {
    return this.expansions.snapshot();
  }
}
