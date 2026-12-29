import { recordNativeTransport } from '../lifecycle-diagnostics.js';
import { BROWSER_IPV4_DELAY_MS, DEFAULT_STUN_ICE } from '../ice-policy.js';
import { offeredVideoCodecs } from '../video-codec-policy.js';

export const nativeAvailable = () => typeof globalThis.window?.roomcast?.nativeIce === 'function';
export function encodeBytes(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
export function decodeBytes(value) {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0)).buffer;
}
export const encodeSDP = value => encodeBytes(new TextEncoder().encode(value));
const decodeSDP = value => new TextDecoder().decode(decodeBytes(value));

export function nativeNetworkReport(network) {
  const report = new Map();
  if (!network.protocol) return report;
  report.set('native-local', { type: 'local-candidate', id: 'native-local', candidateType: network.localType, protocol: network.protocol });
  report.set('native-remote', { type: 'remote-candidate', id: 'native-remote', candidateType: network.remoteType, protocol: network.protocol });
  report.set('native-pair', { type: 'candidate-pair', id: 'native-pair', state: 'succeeded', nominated: true,
    localCandidateId: 'native-local', remoteCandidateId: 'native-remote', currentRoundTripTime: network.rttMs / 1000,
    bytesSent: network.bytesSent, bytesReceived: network.bytesReceived, availableOutgoingBitrate: network.availableBitrate || undefined });
  report.set('native-transport', { type: 'transport', id: 'native-transport', selectedCandidatePairId: 'native-pair' });
  return report;
}

export class NativeEndpoint extends EventTarget {
  constructor() {
    super();
    this.id = crypto.randomUUID();
    this.connectionState = 'new';
    this.waiting = new Map();
    this.remoteCandidates = [];
    this.unsubscribe = window.roomcast.onNativeIce(message => {
      if (message.id !== this.id || this.closed) return;
      if (['prepared','state','open','local-answer','error','stats'].includes(message.event)) {
        recordNativeTransport(this.id, this.role, message);
      }
      switch (message.event) {
        case 'state':
          this.connectionState = message.state;
          this.dispatchEvent(new Event('connectionstatechange'));
          if (message.state === 'failed' || message.state === 'closed') this.fail(new Error('原生连接已断开。'));
          break;
        case 'channel-close': case 'error':
          if (message.reason === 'ice-checks-exhausted') {
            if (this.connectionState === 'connecting') this.fail(Object.assign(new Error('无法与对方建立直连。'), { iceExhausted: true }));
          } else this.fail(new Error(message.reason || '原生数据通道已关闭。'));
          break;
        case 'offer': case 'answer': case 'local-answer':
          if (message.event === 'local-answer') this.initialBitrate = message.initialBitrate;
          this.resolve(message.event, decodeSDP(message.sdp)); break;
        case 'prepared': this.resolve('prepared'); break;
        case 'candidate':
          if (this.mapped && message.source !== 'ordinary') {
            this.mapped.push(message.candidate);
            this.syncMappings();
          } else this.oncandidate?.(message.candidate);
          break;
        case 'feedback': this.onfeedback?.(message); break;
        case 'stats': this.resolve('stats', message); break;
        default: this.onevent?.(message);
      }
    });
  }
  command(cmd, args = {}) {
    if (this.closed) return Promise.reject(new Error('原生连接已关闭。'));
    return window.roomcast.nativeIce({ ...args, cmd, id: this.id });
  }
  sendControl(bytes) {
    return this.command('send', { data: encodeBytes(bytes) });
  }
  wait(event) {
    if (this.closed) throw new Error('原生连接已关闭。');
    const current = this.waiting.get(event);
    if (current) return current.promise;
    const pending = Promise.withResolvers();
    pending.promise.catch(() => {});
    pending.timer = setTimeout(() => this.fail(new Error('原生连接响应超时。')), 12000);
    this.waiting.set(event, pending);
    return pending.promise;
  }
  resolve(event, value) {
    const pending = this.waiting.get(event);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.waiting.delete(event);
    pending.resolve(value);
  }
  async negotiate({ offer, localOffer, receive, audio, video = !!localOffer, control, bitrate }) {
    const started = performance.now();
    if (!offer) this.mapped = [];
    this.role = control ? (offer ? 'host' : 'guest') : (receive ? 'viewer' : 'publisher');
    const prepared = this.wait('prepared');
    await this.command('prepare', { iceServers: DEFAULT_STUN_ICE.map(s => ({ urls: [].concat(s.urls) })) });
    await prepared;
    const description = this.wait(offer ? 'answer' : 'offer');
    const local = localOffer ? this.wait('local-answer') : null;
    const localCodecs = localOffer && video ? offeredVideoCodecs(localOffer) : [];
    const motionVP8 = receive ? localCodecs[0] === 'vp8'
      : localCodecs.includes('vp8') && offeredVideoCodecs(offer)[0] === 'vp8';
    await this.command('create', {
      bitrate, control: !!control, video, audio: !!audio, receive: !!receive, motionVP8,
      offer: offer ? encodeSDP(offer) : '', localOffer: localOffer ? encodeSDP(localOffer) : '',
      profileLevelId: localOffer ? '42e01f' : '',
    });
    if (offer) await this.flushRemote();
    const [sdp, bridge] = await Promise.all([description, local]);
    if (offer) {
      const setup = Math.round(performance.now() - started);
      const sync = this.waitForBrowser ? 'a=x-roomcast-sync:1\r\n' : '';
      return [sdp.replace(/^m=/m, `a=x-roomcast-setup:${setup}\r\n${sync}m=`), bridge];
    }
    this.offeredAt = performance.now();
    return [sdp, bridge];
  }
  alignBrowser(capabilities) {
    const peer = capabilities?.features;
    this.waitForBrowser = peer?.browserWebRtc === true && peer.nativeUdpMux === false;
  }
  browserAnswerSent(oneWayMs = this.pathRttMs / 2) {
    if (!this.waitForBrowser || this.closed) return;
    // The browser starts the IPv6 head start at setRemoteDescription(answer).
    // Its first local mapping can arrive well before our encoder is ready.
    this.waitForBrowser = false;
    this.browserSentAt = performance.now();
    this.remoteMapped ||= [];
    const transit = oneWayMs >= 0 && oneWayMs <= 500 ? oneWayMs : 0;
    this.releaseMappingsAfter(BROWSER_IPV4_DELAY_MS + transit);
  }
  alignBrowserReceipt() {
    if (this.browserSentAt == null || this.closed || !this.remoteMapped) return;
    const elapsed = performance.now() - this.browserSentAt;
    this.browserSentAt = null;
    // Subtract the return trip, not any time the answer spent queued before sending.
    const transit = this.pathRttMs > 0 ? Math.min(elapsed, this.pathRttMs / 2) : elapsed / 2;
    clearTimeout(this.mappingTimer);
    this.releaseMappingsAfter(Math.max(0, BROWSER_IPV4_DELAY_MS - transit));
  }
  async samplePath(control) {
    // Direct room traffic already measures this path without media encoder setup time.
    if (!(control instanceof NativeEndpoint)) return;
    const pair = await control.stats().catch(() => null);
    if (pair?.protocol === 'udp' && pair.rttMs > 0) this.pathRttMs = pair.rttMs;
  }
  async answer(sdp) {
    const setup = /^a=x-roomcast-setup:(\d+)\r?$/m.exec(sdp);
    const elapsed = performance.now() - this.offeredAt;
    await this.command('answer', { answer: encodeSDP(sdp) });
    if (setup) {
      const rtt = this.pathRttMs || elapsed - Number(setup[1]);
      this.oneWayMs = Math.max(0, Math.min(500, Math.round(rtt / 2)));
      const wait = /^a=x-roomcast-ipv4-wait:(\d{1,3})\r?$/m.exec(sdp);
      if (wait) this.browserCheckAt = performance.now() + Math.min(BROWSER_IPV4_DELAY_MS, Number(wait[1])) - this.oneWayMs;
      this.mappingTimer = setTimeout(() => this.syncMappings(true), 1700);
    } else this.syncMappings(true);
    await this.flushRemote();
  }
  syncMappings(expired = false) {
    if (!this.mapped || this.closed) return;
    if (!expired && !(this.mapped.length && this.remoteMapped?.length)) return;
    clearTimeout(this.mappingTimer);
    const outgoing = this.mapped;
    this.mapped = null;
    for (const value of outgoing) this.oncandidate?.(value);
    if (this.remoteMapped) {
      const remaining = (this.browserCheckAt || 0) - performance.now();
      this.releaseMappingsAfter(expired ? 0 : Math.max(this.oneWayMs, remaining));
    }
  }
  releaseMappingsAfter(ms) {
    this.mappingTimer = setTimeout(() => {
      const pending = this.remoteMapped;
      this.remoteMapped = null;
      for (const value of pending) void this.command('candidate', { candidate: value }).catch(error => this.fail(error));
    }, ms);
  }
  async flushRemote() {
    this.remoteReady = true;
    for (const candidate of this.remoteCandidates.splice(0)) await this.candidate(candidate);
  }
  async candidate(candidate) {
    if (!candidate?.candidate) return;
    if (candidate.candidate.length > 2048) throw new Error('原生 ICE 候选无效。');
    if (!this.remoteReady) {
      if (this.remoteCandidates.length < 128) this.remoteCandidates.push(candidate);
      return;
    }
    if ((this.mapped || this.remoteMapped || this.waitForBrowser) && / udp \d+ [\d.]+ \d+ typ srflx\b/i.test(candidate.candidate)) {
      this.remoteMapped ||= [];
      if (this.remoteMapped.length < 128) this.remoteMapped.push(candidate);
      if (!this.waitForBrowser) this.syncMappings();
      return;
    }
    await this.command('candidate', { candidate });
  }
  async stats() {
    const pending = this.wait('stats');
    await this.command('stats');
    return pending;
  }
  fail(error) {
    if (this.closed) return;
    this.close(error);
    this.onfailure?.(error);
  }
  close(error = new DOMException('原生连接已结束。', 'AbortError')) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.mappingTimer);
    recordNativeTransport(this.id, this.role, { event: 'closed' });
    this.unsubscribe();
    void window.roomcast.nativeIce({ cmd: 'close', id: this.id }).catch(() => {});
    for (const pending of this.waiting.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.waiting.clear();
  }
}
