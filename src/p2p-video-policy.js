import { createVideoEncoderGuard } from './video-frame-balance.js';
import { recordP2pNetworkStats } from './p2p-diagnostics.js';

export { readP2pDiagnostics, recordP2pNetworkStats } from './p2p-diagnostics.js';
const numeric = value => typeof value === 'number' && Number.isFinite(value) ? value : null;

export function createP2pVideoPolicy({ pc, sender, quality, route = 'p2p', now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  const guard = createVideoEncoderGuard(quality, now);
  let started = false, stopped = false, timer = null, inFlight = null;
  let lastVideoSentAt = -Infinity;
  let keyFramePending = false;
  let lastKeyFrameRequest = -Infinity;

  const poll = () => {
    if (stopped) return Promise.resolve();
    if (inFlight) return inFlight;
    inFlight = (async () => {
      if (pc.connectionState !== 'connected') { guard.resetSamples(); return; }
      const report = await pc.getStats();
      if (stopped || pc.connectionState !== 'connected' || sender.track?.readyState === 'ended') return;
      const sample = recordP2pNetworkStats(pc, report, 'publisher', null, route);
      const video = sample.streams.find(stat => stat.type === 'outbound-rtp' && stat.kind === 'video');
      if (video?.sampleIntervalMs > 0 && video.sampleIntervalMs <= 3000
        && (video.delta.framesSent > 0 || video.delta.framesEncoded > 0)) lastVideoSentAt = now();
      const decision = await guard.apply(sender, video, () => stopped);
      if (stopped) return;
      const parameters = sender.getParameters();
      if (keyFramePending && parameters.encodings?.length) {
        keyFramePending = false;
        lastKeyFrameRequest = now();
        const encodingOptions = parameters.encodings.map(() => ({ keyFrame: true }));
        await sender.setParameters(parameters, { encodingOptions }).catch(() => {});
      }
      sample.policy = {
        ...decision,
        degradationPreference: parameters.degradationPreference ?? null,
        ...Object.fromEntries(['maxBitrate', 'maxFramerate', 'scaleResolutionDownBy']
          .map(key => [key, numeric(parameters.encodings?.[0]?.[key])])),
      };
    })().catch(() => { guard.resetSamples(); }).finally(() => { inFlight = null; });
    return inFlight;
  };
  const tick = async () => {
    timer = null;
    await poll();
    if (!stopped) timer = schedule(tick, quality.performanceMode === 'smooth' ? 500 : 1000);
  };
  return {
    poll,
    requestKeyFrame() {
      if (keyFramePending || stopped || now() - lastKeyFrameRequest < 2000) return;
      keyFramePending = true;
      void poll();
    },
    expectsVideo() {
      const age = now() - lastVideoSentAt;
      return !stopped && pc.connectionState === 'connected' && (
        !sender.track || sender.track.readyState === 'ended' || (age >= 0 && age < 3000)
      );
    },
    start() { if (started || stopped) return; started = true; void tick(); },
    stop() { stopped = true; if (timer !== null) cancel(timer); timer = null; },
  };
}
