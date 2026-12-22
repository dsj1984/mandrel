/**
 * The handoff's held review judges `acceptance[]`, so the self-eval's keys
 * go: `delivery.acceptanceEval.maxRounds` moves to
 * `delivery.codeReview.maxRounds`, and `delivery.routing.ceremonyProfile`
 * and `delivery.routing.agentModels.acceptance-critic` are stripped.
 */

import nodeFs from 'node:fs';
import {
  AGENTRC_FILENAMES,
  createRetireAgentrcKeyStep,
  readAgentrcConfig,
  resolveAgentrcPath,
} from '../helpers/retire-agentrc-key.js';

const ROLE = 'acceptance-critic';

const retireKeys = createRetireAgentrcKeyStep({
  version: '2.148.0',
  description:
    'move delivery.acceptanceEval.maxRounds to delivery.codeReview.maxRounds ' +
    'and strip delivery.routing.ceremonyProfile and ' +
    `delivery.routing.agentModels.${ROLE} from .agentrc.json and .agentrc.local.json`,
  keys: [
    { path: ['delivery', 'acceptanceEval'] },
    { path: ['delivery', 'routing', 'ceremonyProfile'], pruneDepth: 1 },
    { path: ['delivery', 'routing', 'agentModels', ROLE], pruneDepth: 2 },
  ],
});

/** Moves the round cap unless its new home already carries one. */
function moveMaxRounds(filename, config, { fsImpl, ctx }) {
  const { delivery } = config;
  const maxRounds = delivery.acceptanceEval?.maxRounds;
  if (maxRounds === undefined) return [];
  const kept = delivery.codeReview?.maxRounds;
  if (kept !== undefined) {
    return [
      `  removed ${filename} delivery.acceptanceEval.maxRounds = ${maxRounds}; delivery.codeReview.maxRounds = ${kept} already set`,
    ];
  }
  delivery.codeReview = { ...delivery.codeReview, maxRounds };
  fsImpl.writeFileSync(
    resolveAgentrcPath(ctx, filename),
    `${JSON.stringify(config, null, 2)}\n`,
  );
  return [
    `  moved ${filename} delivery.acceptanceEval.maxRounds = ${maxRounds} to delivery.codeReview.maxRounds`,
  ];
}

function strippedLines(filename, { routing }) {
  const profile = routing?.ceremonyProfile;
  const model = routing?.agentModels?.[ROLE];
  return [
    ...(profile === undefined
      ? []
      : [
          `  removed ${filename} delivery.routing.ceremonyProfile = "${profile}"; ${
            profile === 'strict'
              ? 'covered by the new default: a fresh reviewer judges every Story'
              : 'behaviour change: a fresh reviewer now judges every Story'
          }`,
        ]),
    ...(model === undefined
      ? []
      : [
          `  removed ${filename} delivery.routing.agentModels.${ROLE}; the role is gone`,
        ]),
  ];
}

export const retireAcceptanceSelfEval = {
  ...retireKeys,
  apply(ctx) {
    const fsImpl = ctx?.fs ?? nodeFs;
    const log = ctx?.log ?? console.log;
    for (const filename of AGENTRC_FILENAMES) {
      const config = readAgentrcConfig(ctx, filename, fsImpl);
      if (!config?.delivery) continue;
      const lines = [
        ...moveMaxRounds(filename, config, { fsImpl, ctx }),
        ...strippedLines(filename, config.delivery),
      ];
      for (const line of lines) log(line);
    }
    retireKeys.apply(ctx);
  },
};
