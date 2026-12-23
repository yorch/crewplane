// The supervisor stamps its state about once a second whether anything happened
// or not. Those times say that it is alive, not that something changed, so they
// are kept apart from the content that makes the page render again. Pure.

/**
 * What a snapshot says, as one string, without the times that move by
 * themselves (the server leaves out the same ones, see `steadyContent` in
 * src/engine/dashboard/live.ts).
 */
export function contentSignature({ updatedAt: _updatedAt, headless, ...rest }) {
  if (!headless) return JSON.stringify([rest, headless]);
  const { checkedAt: _checkedAt, configReload, lanes, ...steady } = headless;
  return JSON.stringify([
    rest,
    steady,
    configReload && { ...configReload, evaluatedAt: undefined },
    lanes?.map(({ heartbeatAt: _heartbeatAt, ...lane }) => lane),
  ]);
}

/** The times left out above. */
export const heartbeatOf = (snapshot) => ({
  checkedAt: snapshot.headless?.checkedAt ?? null,
  reloadEvaluatedAt: snapshot.headless?.configReload?.evaluatedAt ?? null,
});

/** Moves a shown snapshot to a newer heartbeat; false when it has none or is newer. */
export function applyHeartbeat(snapshot, beat) {
  const headless = snapshot?.headless;
  const at = Date.parse(beat?.checkedAt);
  if (!headless?.checkedAt || !Number.isFinite(at)) return false;
  if (at <= Date.parse(headless.checkedAt)) return false;
  headless.checkedAt = beat.checkedAt;
  if (headless.configReload && beat.reloadEvaluatedAt)
    headless.configReload.evaluatedAt = beat.reloadEvaluatedAt;
  for (const lane of headless.lanes ?? [])
    if (lane.heartbeatAt) lane.heartbeatAt = beat.checkedAt;
  return true;
}
