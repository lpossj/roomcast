import { isCampusCandidate } from './campus-session.js';
import { DEFAULT_STUN_ICE } from '../server/stun-servers.mjs';
import { recordFailure } from './lifecycle-diagnostics.js';
export { DEFAULT_STUN_ICE } from '../server/stun-servers.mjs';
const IPV6 = { delay: 0, preference: 126 };
export const BROWSER_IPV4_DELAY_MS = 450;
const IPV4 = { delay: BROWSER_IPV4_DELAY_MS, preference: 110 };
const RELAY = { delay: 2400, preference: 0 };

const urlsOf = item => Array.isArray(item?.urls) ? item.urls : [item?.urls];

export function mediaIceServers(value = DEFAULT_STUN_ICE) {
  const stun = (Array.isArray(value) ? value : []).flatMap(item => {
    const urls = urlsOf(item).filter(url => typeof url === 'string' && /^stun:/i.test(url) && url.length <= 512);
    return urls.length ? [{ urls: urls.length === 1 ? urls[0] : urls }] : [];
  });
  return stun.length ? stun : [...DEFAULT_STUN_ICE];
}

export function turnIceServers(value = []) {
  return (Array.isArray(value) ? value : []).flatMap(item => {
    const urls = urlsOf(item).filter(
      url => typeof url === 'string'
        && /^turns?:/i.test(url)
        && url.length <= 512,
    );

    if (!urls.length) return [];

    const server = {
      urls: urls.length === 1 ? urls[0] : urls,
    };

    if (typeof item?.username === 'string') server.username = item.username;
    if (typeof item?.credential === 'string') server.credential = item.credential;

    return [server];
  });
}

export function containsTurn(value) {
  return (Array.isArray(value) ? value : []).some(item => urlsOf(item).some(url => typeof url === 'string' && /^turns?:/i.test(url)));
}

function prioritizeCandidate(candidate) {
  const parts = candidate.trim().split(/\s+/);
  const policy = parts[parts.indexOf('typ') + 1] === 'relay' ? RELAY
    : parts[4]?.includes(':') ? IPV6 : IPV4;
  const priority = Number(parts[3]);
  if (parts[0].startsWith('candidate:') && Number.isFinite(priority)) {
    parts[3] = String(policy.preference * 0x1000000 + (priority % 0x1000000));
    candidate = parts.join(' ');
  }
  return { candidate, delay: policy.delay };
}

// Native offerers hold their mapped candidates until both sides have a mapping.
// Report answer preparation separately from the round trip used for that handoff.
export function browserAnswerTiming(pc, sdp) {
  if (!pc.roomcastIceStarted) return sdp;
  const elapsed = Math.round(performance.now() - pc.roomcastIceStarted);
  const remaining = Math.max(0, BROWSER_IPV4_DELAY_MS - elapsed);
  return sdp.replace(/^m=/m, `a=x-roomcast-setup:${elapsed}\r\na=x-roomcast-ipv4-wait:${remaining}\r\nm=`);
}

export function installIcePolicy(target = window) {
  const Native = target.RTCPeerConnection;
  if (!Native || Native.roomcastIcePolicy) return;
  class PreferredPeerConnection extends Native {
    static roomcastIcePolicy = true;
    constructor(config = {}, constraints) {
      const scoped = config?.roomcastIcePolicy === true;
      const nativeOnly = target.roomcast?.physicalDirect === true && !config?.roomcastLocalBridge;
      const nativeConfig = { ...config };
      delete nativeConfig.roomcastIcePolicy;
      delete nativeConfig.roomcastLocalBridge;
      super(nativeOnly ? { ...nativeConfig, iceServers: [], iceTransportPolicy: 'relay' } :
        scoped ? { ...nativeConfig, iceTransportPolicy: 'all' } : nativeConfig, constraints);
      this.roomcastNativeOnly = nativeOnly;
      this.roomcastIcePolicyEnabled = scoped && !nativeOnly;
      this.roomcastDelayedCandidates = new Map();
      this.roomcastRemoteCandidates = [];
      this.roomcastIceStarted = 0;
      this.addEventListener('icecandidate', event => {
        if (!this.roomcastCampus && isCampusCandidate(event.candidate?.candidate)) event.stopImmediatePropagation();
      });
    }
    get localDescription() {
      const description = super.localDescription;
      if (!description?.sdp) return description;
      const sdp = this.roomcastCampus ? description.sdp : stripCampusCandidates(description.sdp);
      return sdp === description.sdp ? description : new RTCSessionDescription({ type: description.type, sdp });
    }
    setConfiguration(config) {
      if (this.roomcastNativeOnly) return super.setConfiguration({ ...config, iceServers: [], iceTransportPolicy: 'relay' });
      if (this.roomcastCampus) {
        this.roomcastIcePolicyEnabled = false;
        const nativeConfig = { ...config };
        delete nativeConfig.roomcastIcePolicy;
        return super.setConfiguration(nativeConfig);
      }
      if (!this.roomcastIcePolicyEnabled && config?.roomcastIcePolicy !== true) return super.setConfiguration(config);
      this.roomcastIcePolicyEnabled = true;
      const nativeConfig = { ...config };
      delete nativeConfig.roomcastIcePolicy;
      return super.setConfiguration({ ...nativeConfig, iceTransportPolicy: 'all' });
    }
    roomcastOperationError(operation, cause) {
      if (cause?.roomcastPeerConnection === this && cause.roomcastOperation) return cause;
      const name = cause?.name || 'Error';
      recordFailure(operation, cause, { pc: this });
      console.warn('[Roomcast WebRTC]', { operation, name, signalingState: this.signalingState, iceConnectionState: this.iceConnectionState });
      return Object.assign(new Error(cause?.message || 'WebRTC operation failed.'), {
        name,
        roomcastOperation: operation,
        roomcastErrorName: name,
        roomcastPeerConnection: this,
        cause,
      });
    }
    async createOffer(options) {
      try { return await super.createOffer(options); }
      catch (error) { throw this.roomcastOperationError('createOffer', error); }
    }
    async createAnswer(options) {
      try { return await super.createAnswer(options); }
      catch (error) { throw this.roomcastOperationError('createAnswer', error); }
    }
    async setLocalDescription(description) {
      if (this.roomcastCampusPreparation) {
        try { await this.roomcastCampusPreparation; }
        catch (error) { throw this.roomcastOperationError('prepareCampus', error); }
      }
      if (!this.roomcastCampus && description?.sdp) description = { type: description.type, sdp: stripCampusCandidates(description.sdp) };
      try { return await super.setLocalDescription(description); }
      catch (error) { throw this.roomcastOperationError('setLocalDescription', error); }
    }
    async setRemoteDescription(description) {
      await Promise.resolve();
      if (!this.roomcastCampus && description?.sdp) description = { type: description.type, sdp: stripCampusCandidates(description.sdp) };
      const deferred = [];
      let endOfCandidates = false;
      if (this.roomcastIcePolicyEnabled && description?.sdp) {
        this.roomcastIceStarted = performance.now();
        const sections = description.sdp.split(/(?=^m=)/m);
        let index = -1;
        const sdp = sections.map(section => {
          if (section.startsWith('m=')) index++;
          const mid = section.match(/^a=mid:(.*)\r?$/m)?.[1]?.trim();
          return section.split(/\r?\n/).filter(line => {
            if (line === 'a=end-of-candidates') { endOfCandidates = true; return false; }
            if (!line.startsWith('a=candidate:')) return true;
            deferred.push({ candidate: line.slice(2), sdpMid: mid ?? null, sdpMLineIndex: Math.max(0, index) });
            return false;
          }).join('\r\n');
        }).join('');
        description = { type: description.type, sdp };
      }
      try { await super.setRemoteDescription(description); }
      catch (error) {
        const failure = this.roomcastOperationError('setRemoteDescription', error);
        for (const pending of this.roomcastRemoteCandidates.splice(0)) pending.reject(failure);
        throw failure;
      }
      if (this.remoteDescription) {
        for (const pending of this.roomcastRemoteCandidates.splice(0)) {
          this.addIceCandidate(pending.candidate).then(pending.resolve, pending.reject);
        }
      }
      await Promise.allSettled(deferred.map(candidate => this.addIceCandidate(candidate)));
      if (endOfCandidates) await Promise.allSettled([this.addIceCandidate(null)]);
    }
    async roomcastApplyIceCandidate(candidate) {
      try {
        const result = await super.addIceCandidate(candidate);
        this.roomcastIceCandidateResult?.(candidate, true);
        return result;
      } catch (error) {
        this.roomcastIceCandidateResult?.(candidate, false);
        throw error;
      }
    }
    async addIceCandidate(candidate) {
      try {
        if (!this.roomcastCampus && isCampusCandidate(candidate?.candidate)) return;
        if (this.signalingState === 'closed') return;
        if (!this.remoteDescription) {
          return await new Promise((resolve, reject) => this.roomcastRemoteCandidates.push({ candidate, resolve, reject }));
        }
        if (!this.roomcastIcePolicyEnabled) return await this.roomcastApplyIceCandidate(candidate);
        const value = candidate?.toJSON ? candidate.toJSON() : candidate;
        if (!value?.candidate) {
          await Promise.all(this.roomcastDelayedCandidates.keys());
          if (this.signalingState !== 'closed') return await super.addIceCandidate(null);
          return;
        }
        const now = performance.now();
        if (!this.roomcastIceStarted) this.roomcastIceStarted = now;
        const policy = prioritizeCandidate(value.candidate);
        const normalized = { ...value, candidate: policy.candidate };
        const delay = policy.delay - (now - this.roomcastIceStarted);
        if (delay <= 0) return await this.roomcastApplyIceCandidate(normalized);

        let cancel;
        const pending = new Promise(resolve => {
          const timer = setTimeout(resolve, delay);
          cancel = () => { clearTimeout(timer); resolve(); };
        }).then(() => {
          if (this.signalingState !== 'closed') return this.roomcastApplyIceCandidate(normalized);
        });
        this.roomcastDelayedCandidates.set(pending, cancel);
        try { return await pending; }
        finally { this.roomcastDelayedCandidates.delete(pending); }
      } catch (error) {
        throw this.roomcastOperationError('addIceCandidate', error);
      }
    }
    close() {
      for (const pending of this.roomcastRemoteCandidates.splice(0)) pending.resolve();
      for (const cancel of this.roomcastDelayedCandidates.values()) cancel();
      this.roomcastDelayedCandidates.clear();
      super.close();
      const cleanup = this.roomcastCampusCleanup;
      this.roomcastCampusCleanup = null;
      cleanup?.();
    }
  }
  target.RTCPeerConnection = PreferredPeerConnection;
}

function stripCampusCandidates(sdp) {
  return sdp.split(/\r?\n/).filter(line => !line.startsWith('a=candidate:') || !isCampusCandidate(line.slice(2))).join('\r\n');
}

export function createRoomcastPeerConnection(config = {}, constraints) {
  const relayOnly = config?.iceTransportPolicy === 'relay';

  return new RTCPeerConnection(
    {
      ...config,
      roomcastIcePolicy: !relayOnly,
      iceTransportPolicy: relayOnly ? 'relay' : 'all',
    },
    constraints,
  );
}
