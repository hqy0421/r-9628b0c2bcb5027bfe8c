import { preloadOptions } from '../scheduling/plan.mjs';
import {
  element, heading, note, button, routeButton, field, table, metrics,
  formatBytes, integerInput, form, panel,
} from './elements.mjs';

function groupDepthInTree(path) {
  return path === '/' ? 0 : path.split('/').filter(Boolean).length;
}

function groupCell(desk, run, group, open) {
  const expanded = group.expanded;
  const toggle = button(expanded ? '▾' : '▸', () => run(() => desk.toggleFrontierGroup(group.path)), {
    className: 'frontier-toggle',
    'data-frontier-toggle': group.path,
    'aria-expanded': String(expanded),
    'aria-label': (expanded ? 'Collapse ' : 'Expand ') + group.title,
    title: expanded ? 'Collapse this group' : 'Expand one catalogue layer',
  });
  const link = routeButton({ path: group.path, title: group.title, entry: group.entry }, open);
  const badge = expanded
    ? element('span', { className: 'layer-badge', text: 'layer ' + group.depth })
    : element('span', { className: 'layer-badge is-collapsed', text: 'entry' });
  const deepen = expanded
    ? button('+ layer', () => run(() => desk.deepenFrontierGroup(group.path)), {
      className: 'frontier-deepen',
      'data-frontier-deepen': group.path,
      disabled: group.depth >= group.maxDepth,
      title: group.depth >= group.maxDepth ? 'All layers revealed' : 'Reveal one more layer',
    })
    : null;
  const head = element('div', { className: 'frontier-head' }, toggle, link, badge, deepen);
  const layers = expanded
    ? element('ul', { className: 'frontier-layers' },
      ...group.routes.filter(route => route.layer > 0).map(route =>
        element('li', { className: 'frontier-layer-row' },
          routeButton(route, open),
          element('span', { className: 'layer-tag', text: 'L' + route.layer }),
        )),
    )
    : null;
  return element('li', {
    className: 'frontier-cell' + (expanded ? ' is-expanded' : ''),
    'data-frontier-group': group.path,
    style: 'padding-left:' + (groupDepthInTree(group.path) * 0.8) + 'rem',
  }, head, layers);
}

function corridorReport(desk, run, open) {
  const batch = desk.lastFrontierBatch();
  if (!batch) {
    return note('Expand groups to the catalogue layer you want to read, then submit one frontier preload. ' +
      'Collapsed groups preload only their entry; expanded groups are read to the layer shown at submission.');
  }
  const corridor = desk.preload.corridor(batch);
  const readyCount = corridor.groups.filter(group => group.complete).length;
  const rows = corridor.groups.map(group => [
    (group.complete ? '✓ ' : '✗ ') + group.title,
    group.path,
    group.depth > 0 ? 'layer ' + group.depth : 'entry only',
    group.preparedCount + '/' + group.routeCount,
    group.issues.length
      ? group.issues.map(issue =>
        (issue.kind === 'budget' ? 'over budget · ' : 'read failed · ') + issue.title).join('; ')
      : '—',
  ]);
  const boxes = [];
  if (corridor.restricted && corridor.limit) {
    const blocked = corridor.groups.filter(group => !group.complete);
    boxes.push(element('div', { className: 'corridor-box is-restricted', role: 'status' },
      element('p', { className: 'corridor-title', text: 'Continuation boundary' }),
      note('Only the first genuinely fully prepared group is guaranteed from this batch: ' +
        corridor.limit.title + ' (' + corridor.limit.path + ').'),
      element('ul', { className: 'corridor-blocked' },
        ...blocked.map(group => element('li', {},
          element('strong', { text: group.title + ' (' + group.path + ')' }),
          element('span', { text: ' — ' + group.issues.map(issue =>
            (issue.kind === 'budget' ? 'leaf over budget: ' : 'read failure: ') + issue.title).join('; ') }),
        )),
      ),
      note('The incomplete group stays outside the batch corridor: the desk will not jump back into it to cold-load its missing leaf.'),
      element('div', { className: 'controls' },
        button('Continue to ' + corridor.limit.title, () => run(() => desk.open(corridor.continuationPath())), {
          'data-frontier-continue': corridor.limit.path,
        }),
        desk.frontierGuard
          ? button('Release corridor guard', () => run(() => desk.releaseFrontierGuard()), {
            'data-frontier-release': 'true',
          })
          : null,
      ),
    ));
  } else if (corridor.restricted) {
    boxes.push(element('div', { className: 'corridor-box is-restricted', role: 'alert' },
      note('No group in this frontier is fully prepared; every continuation would require a cold load.')));
  } else {
    boxes.push(element('div', { className: 'corridor-box is-open', role: 'status' },
      note('Every frontier group is fully prepared. Continuation stays warm across the submitted scope.')));
  }
  if (desk.frontierGuard) {
    boxes.push(note('Corridor guard active: navigation into an unprepared leaf of an incomplete group is blocked.'));
  }
  return panel(
    heading('Frontier batch ' + batch.id, 3),
    note((batch.finish === null ? 'Running' : 'Completed') + ' · ' + readyCount + '/' +
      corridor.groups.length + ' groups fully prepared · scope frozen at submission'),
    table(['Group', 'Path', 'Expansion', 'Ready', 'Unprepared leaves'], rows, 'Frontier group verdict'),
    ...boxes,
  );
}

export function frontierPanel(desk, run) {
  if (!desk.preload?.expansions) return null;
  const open = path => run(() => desk.open(path));
  const plan = desk.frontierPlan();
  const busy = !!desk.preload.current;
  const optionsForm = form([
    field('Parallel imports', integerInput('frontier-lanes', plan.settings.lanes, 1, 4)),
    field('Max bytes per page', integerInput('frontier-per-page', plan.settings.perPage, 0, 2 ** 24)),
  ], 'Apply limits', data => run(() => {
    desk.planOptions = preloadOptions({
      lanes: Number(data.get('frontier-lanes')),
      perPage: Number(data.get('frontier-per-page')),
    });
    desk.refresh();
  }));
  const tree = element('ul', { className: 'frontier-tree' },
    ...plan.groups.map(group => groupCell(desk, run, group, open)));
  return element('section', { className: 'frontier-panel', 'data-frontier-panel': 'true' },
    heading('Catalogue frontier', 3),
    note('Expand groups to the layer you can see, then submit one preload for the whole frontier. After submission the groups collapse; the batch keeps the scope captured now.'),
    metrics([
      { label: 'Expanded groups', value: plan.groups.filter(group => group.expanded).length },
      { label: 'Frontier sheets', value: plan.jobs.length + plan.skipped.length },
      { label: 'New modules', value: plan.distinct.length },
      { label: 'Cold bytes', value: formatBytes(plan.estimate) },
    ]),
    optionsForm,
    element('div', { className: 'frontier-controls controls' },
      button('Expand all layers', () => run(() => desk.expandAllFrontierGroups()), {
        'data-frontier-all': 'true',
      }),
      button('Collapse groups', () => run(() => desk.collapseFrontierGroups()), {
        'data-frontier-collapse': 'true',
      }),
      button('Submit frontier preload', () => run(() => desk.submitFrontier()), {
        'data-action': 'frontier-stage',
        disabled: busy,
        title: 'Submit one preload for the visible catalogue frontier',
      }),
    ),
    tree,
    corridorReport(desk, run, open),
  );
}
