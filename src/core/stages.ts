/**
 * The stage names the organisers' starter kit uses for its Track 3 loop. Peng reports them next
 * to its own, more detailed states, so its output reads the same way as the kit's reference loop.
 */
export type KitStage = 'NEEDS_ONE_TIME_ACTIVATION' | 'PREFLIGHT_ABORTED_NO_QUOTA_BURNED' | 'READY_FOR_GASLESS_EXECUTION' | 'BROADCASTED_0X53';

export const KIT_STAGES: Record<KitStage, string> = {
  NEEDS_ONE_TIME_ACTIVATION: 'The sender has never been funded; it must be activated once before any gasless send.',
  PREFLIGHT_ABORTED_NO_QUOTA_BURNED: 'The preflight blocked the send before signing. No quota was used and nobody paid.',
  READY_FOR_GASLESS_EXECUTION: 'The preflight passed: sponsor policy, target simulation and sizing all allow it.',
  BROADCASTED_0X53: 'The signed 0x53 transaction was accepted by the RPC.',
};

/** Kit stage for a preview verdict. */
export function kitStageForPreview(p: { verdict: 'ALLOW' | 'BLOCK'; reason: string | null }): KitStage {
  if (p.verdict === 'ALLOW') return 'READY_FOR_GASLESS_EXECUTION';
  return p.reason === 'NOT_ACTIVATED' ? 'NEEDS_ONE_TIME_ACTIVATION' : 'PREFLIGHT_ABORTED_NO_QUOTA_BURNED';
}

/** Kit stage for an agent-loop state, where one applies. */
export function kitStageForState(state: string, verdict?: 'ALLOW' | 'BLOCK'): KitStage | undefined {
  if (state === 'NEEDS_ACTIVATION') return 'NEEDS_ONE_TIME_ACTIVATION';
  if (state === 'PREVIEW' && verdict) return verdict === 'ALLOW' ? 'READY_FOR_GASLESS_EXECUTION' : 'PREFLIGHT_ABORTED_NO_QUOTA_BURNED';
  if (state === 'CLASSIFY') return 'BROADCASTED_0X53';
  return undefined;
}
