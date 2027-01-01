export function selectActionId(profile, actorType, movementValue, hasLinkedActor) {
  if (!Number.isSafeInteger(movementValue)) {
    throw new TypeError('Movement value must be a safe integer.');
  }
  const actor = profile?.actor_types?.[String(actorType)];
  if (!actor) throw new RangeError(`No action table for actor type ${actorType}.`);

  const branchName = hasLinkedActor ? 'with_linked_actor' : 'without_linked_actor';
  const rules = profile.selector?.[branchName];
  if (!Array.isArray(rules)) throw new TypeError(`Missing selector branch: ${branchName}.`);
  const match = rules.find((rule) =>
    (rule.min === undefined || movementValue >= rule.min) &&
    (rule.max === undefined || movementValue <= rule.max));
  if (!match || !Object.hasOwn(actor.actions || {}, String(match.action_id))) {
    throw new RangeError(`No action matches movement value ${movementValue}.`);
  }
  return match.action_id;
}

export function decodeActionClip(profile, actorType, actionId) {
  const actor = profile?.actor_types?.[String(actorType)];
  const action = actor?.actions?.[String(actionId)];
  if (!action) throw new RangeError(`No action ${actionId} for actor type ${actorType}.`);

  const start = action.body_frame_start;
  const end = action.body_frame_end;
  const stepTicks = action.frame_step_ticks ?? 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    throw new TypeError(`Invalid body-frame range for action ${actionId}.`);
  }
  if (!Number.isSafeInteger(stepTicks) || stepTicks < 1) {
    throw new TypeError(`Invalid frame step for action ${actionId}.`);
  }
  return { start, end, stepTicks };
}

export function sampleActionScript(script, tick) {
  if (!Number.isSafeInteger(tick) || tick < 0) {
    throw new TypeError('Timeline tick must be a non-negative safe integer.');
  }
  if (!script || !Array.isArray(script.poseRanges)) {
    throw new TypeError('A decoded action script is required.');
  }

  let remaining = tick;
  for (const range of script.poseRanges) {
    const direction = Math.sign(range.end - range.start);
    const duration = Math.abs(range.end - range.start) + 1;
    if (remaining < duration) {
      return {
        actionId: script.actionId,
        bodyFrame: range.start + direction * remaining,
        poseRanges: script.poseRanges,
        input: null,
      };
    }
    remaining -= duration;
  }
  const finalRange = script.poseRanges[script.poseRanges.length - 1];
  return {
    actionId: script.actionId,
    bodyFrame: finalRange ? finalRange.end : null,
    poseRanges: script.poseRanges,
    input: null,
  };
}

export function listActionTimelineStates(profile, actorType, scripts = []) {
  const actor = profile?.actor_types?.[String(actorType)];
  if (!actor) throw new RangeError(`No action table for actor type ${actorType}.`);

  const branches = [
    { id: 'without_linked_actor', hasLinkedActor: false },
    { id: 'with_linked_actor', hasLinkedActor: true },
  ];
  return branches.flatMap((branch) => {
    const rules = profile.selector?.[branch.id];
    if (!Array.isArray(rules)) throw new TypeError(`Missing selector branch: ${branch.id}.`);
    return rules.map((rule, index) => {
      const movementValue = Number.isSafeInteger(rule.min)
        ? rule.min
        : (Number.isSafeInteger(rule.max) ? rule.max : 0);
      const actionId = selectActionId(profile, actorType, movementValue, branch.hasLinkedActor);
      if (actionId !== rule.action_id) {
        throw new TypeError(`Unreachable selector rule in branch: ${branch.id}.`);
      }
      const script = scripts[actionId];
      const clip = decodeActionClip(profile, actorType, actionId);
      return {
        id: `${branch.id}:${index}`,
        kind: 'selector',
        hasLinkedActor: branch.hasLinkedActor,
        movementValue,
        min: rule.min ?? null,
        max: rule.max ?? null,
        actionId,
        script: script || null,
        clip,
        durationTicks: script?.durationTicks
          ?? (Math.floor((clip.end - clip.start) / clip.stepTicks) + 1),
      };
    });
  });
}

export function sampleActionTimeline(profile, actorType, keys, tick, loop = false) {
  if (!Number.isSafeInteger(tick) || tick < 0) {
    throw new TypeError('Timeline tick must be a non-negative safe integer.');
  }
  if (!Array.isArray(keys) || !keys.length) throw new TypeError('Timeline requires at least one state key.');

  const ordered = [...keys].sort((a, b) => a.tick - b.tick);
  if (ordered[0].tick !== 0) throw new TypeError('Timeline requires an initial state key at tick 0.');

  let input = null;
  let actionId = null;
  let actionStartTick = 0;
  for (const key of ordered) {
    if (!Number.isSafeInteger(key.tick) || key.tick < 0) throw new TypeError('Invalid timeline state-key tick.');
    if (key.tick > tick) break;
    const nextActionId = selectActionId(profile, actorType, key.movement_value, key.has_linked_actor);
    if (nextActionId !== actionId) {
      actionId = nextActionId;
      actionStartTick = key.tick;
    }
    input = key;
  }

  const clip = decodeActionClip(profile, actorType, actionId);
  const frameCount = clip.end - clip.start + 1;
  const frameOffset = Math.floor((tick - actionStartTick) / clip.stepTicks);
  const frameIndex = loop ? frameOffset % frameCount : Math.min(frameOffset, frameCount - 1);
  return {
    actionId,
    actionStartTick,
    bodyFrame: clip.start + frameIndex,
    input,
    clip,
  };
}
