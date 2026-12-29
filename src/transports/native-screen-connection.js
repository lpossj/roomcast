import { NativeEndpoint, nativeNetworkReport } from './native-endpoint.js';
import { withScreenStartBitrate } from '../video-sender-settings.js';

export class NativeScreenConnection extends EventTarget {
  constructor(receive, bitrateKbps = 4500, audioOnly = false) {
    super();
    this.receive = receive;
    this.audioOnly = audioOnly;
    this.bitrateLimit = Math.max(128000, (bitrateKbps || 4500) * 1000);
    this.local = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', roomcastLocalBridge: true });
    this.endpoint = new NativeEndpoint();
    this.pending = [];
    this.localCandidates = [];
    this.local.onicecandidate = ({ candidate }) => {
      if (!candidate || this.closed) return;
      if (!this.bridgeReady) this.localCandidates.push(candidate.toJSON());
      else void this.endpoint.command('local-candidate', { candidate: candidate.toJSON() }).catch(error => this.endpoint.fail(error));
    };
    this.endpoint.oncandidate = candidate => {
      if (this.localDescription) this.emitCandidate(candidate);
      else this.pending.push(candidate);
    };
    this.endpoint.onfeedback = sample => {
      if (sample.burst || sample.bitrate > 0) return this.updateVideo(sample);
      this.feedback = { fractionLost: sample.fractionLost / 256, jitter: sample.jitter / 90000, timestamp: performance.now() };
    };
    this.local.ontrack = event => this.ontrack?.(event);
    this.local.onconnectionstatechange = () => this.changed();
    this.endpoint.addEventListener('connectionstatechange', () => this.changed());
    this.endpoint.onfailure = () => { this.failed = true; this.changed(); };
  }
  get connectionState() {
    if (this.closed) return 'closed';
    const states = [this.local.connectionState, this.endpoint.connectionState];
    if (this.failed || states.includes('failed') || states.includes('closed')) return 'failed';
    if (states.includes('disconnected')) return 'disconnected';
    return states.every(s => s === 'connected') ? 'connected' : 'connecting';
  }
  changed() {
    this.onconnectionstatechange?.();
    this.dispatchEvent(new Event('connectionstatechange'));
  }
  emitCandidate(candidate) { this.onicecandidate?.({ candidate: { toJSON: () => candidate } }); }
  addTrack(...args) { return this.local.addTrack(...args); }
  addTransceiver(...args) { return this.local.addTransceiver(...args); }
  getSenders() { return this.local.getSenders(); }
  getReceivers() { return this.local.getReceivers(); }
  async describe(type) {
    const localOffer = await this.local.createOffer();
    await this.local.setLocalDescription(localOffer);
    const [sdp, localAnswer] = await this.endpoint.negotiate({
      offer: this.remoteDescription?.sdp, localOffer: this.local.localDescription.sdp,
      receive: this.receive, bitrate: this.bitrateLimit, video: !this.audioOnly,
      audio: this.receive || this.getSenders().some(s => s.track?.kind === 'audio'),
    });
    this.bridgeReady = true;
    for (const candidate of this.localCandidates.splice(0)) await this.endpoint.command('local-candidate', { candidate });
    const initial = Math.min(this.bitrateLimit, this.endpoint.initialBitrate || this.bitrateLimit);
    const bridgeAnswer = this.receive ? localAnswer : withScreenStartBitrate(localAnswer, initial / 1000);
    await this.local.setRemoteDescription({ type: 'answer', sdp: bridgeAnswer });
    return { type, sdp };
  }
  createOffer() { return this.describe('offer'); }
  createAnswer() { return this.describe('answer'); }
  async setLocalDescription(description) {
    this.localDescription = description;
    for (const candidate of this.pending.splice(0)) this.emitCandidate(candidate);
  }
  async setRemoteDescription(description) {
    if (description.type === 'answer') await this.endpoint.answer(description.sdp);
    this.remoteDescription = description;
  }
  addIceCandidate(candidate) { return this.endpoint.candidate(candidate); }
  updateVideo({ bitrate, burst } = {}) {
    if (this.closed || this.receive || this.audioOnly) return;
    if (bitrate > 0) this.videoBudget = Math.min(this.bitrateLimit, bitrate);
    // Let a damaged group of frames drain before sending the next key frame.
    if (burst && !this.resumeTimer) {
      this.resumeTimer = setTimeout(() => {
        this.resumeTimer = null;
        this.updateVideo();
      }, 180);
    }
    this.videoUpdates = (this.videoUpdates || Promise.resolve())
      .then(() => this.applyVideoBudget()).catch(error => this.endpoint.fail(error));
  }
  async applyVideoBudget() {
    if (this.closed) return;
    const sender = this.getSenders().find(value => value.track?.kind === 'video');
    // Another encoder update may invalidate the transaction. Retry once with fresh parameters.
    for (let attempt = 0; attempt < 2 && !this.closed; attempt++) {
      const params = sender?.getParameters();
      const encoding = params?.encodings?.[0];
      if (!encoding || sender.track?.readyState !== 'live') return;
      const active = !this.resumeTimer;
      const limit = this.videoBudget || this.bitrateLimit;
      if (encoding.active === active && encoding.maxBitrate === limit) return;
      const resume = active && !encoding.active;
      encoding.active = active;
      encoding.maxBitrate = limit;
      try {
        const keyFrame = resume && !attempt ? { encodingOptions: [{ keyFrame: true }] } : undefined;
        await sender.setParameters(params, keyFrame);
        return;
      } catch (error) {
        if (attempt && resume && !this.closed) throw error;
      }
    }
  }
  async getStats() {
    const [local, network] = await Promise.all([this.local.getStats(), this.endpoint.stats()]);
    const result = new Map(local);
    for (const [id, item] of local) {
      if (['local-candidate','remote-candidate','candidate-pair','transport','remote-inbound-rtp'].includes(item.type)) result.delete(id);
      if (item.type === 'outbound-rtp' && item.kind === 'video' && this.feedback && !this.receive) {
        const remoteId = item.remoteId || 'native-receiver';
        result.set(id, { ...item, remoteId });
        result.set(remoteId, { ...this.feedback, type: 'remote-inbound-rtp', kind: 'video', id: remoteId, localId: id });
      }
    }
    for (const [id, item] of nativeNetworkReport(network)) result.set(id, item);
    for (const [id, item] of result) {
      if (item.type === 'inbound-rtp' || item.type === 'outbound-rtp') result.set(id, { ...item, transportId: 'native-transport' });
    }
    return result;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.resumeTimer);
    this.endpoint.close();
    this.local.onicecandidate = this.local.ontrack = this.local.onconnectionstatechange = null;
    this.local.close();
  }
}
