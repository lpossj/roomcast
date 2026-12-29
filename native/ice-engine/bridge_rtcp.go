package main

import (
	"context"
	"math/bits"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/cc"
	"github.com/pion/interceptor/pkg/gcc"
	"github.com/pion/interceptor/pkg/nack"
	"github.com/pion/interceptor/pkg/report"
	"github.com/pion/interceptor/pkg/twcc"
	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
)

const captureTimeURI = "http://www.webrtc.org/experiments/rtp-hdrext/abs-capture-time"

func captureTimeID(extensions []webrtc.RTPHeaderExtensionParameter) uint8 {
	for _, ext := range extensions {
		if ext.URI == captureTimeURI && ext.ID > 0 && ext.ID <= 255 {
			return uint8(ext.ID)
		}
	}
	return 0
}

func bridgeInterceptors(media *webrtc.MediaEngine, sendBudget int, hasTWCC bool) (*interceptor.Registry, func() int, error) {
	registry := &interceptor.Registry{}
	for _, kind := range []webrtc.RTPCodecType{webrtc.RTPCodecTypeAudio, webrtc.RTPCodecTypeVideo} {
		if err := media.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: captureTimeURI}, kind); err != nil {
			return nil, nil, err
		}
	}
	var estimate cc.BandwidthEstimator
	if sendBudget > 0 {
		controller, err := cc.NewInterceptor(func() (cc.BandwidthEstimator, error) {
			// The user's ceiling is not a path estimate. Give TWCC time to
			// measure the path before a large opening frame fills the uplink.
			initial := sendBudget
			if hasTWCC {
				initial = min(sendBudget, 2_500_000)
			}
			return gcc.NewSendSideBWE(gcc.SendSideBWEInitialBitrate(initial), gcc.SendSideBWEMaxBitrate(sendBudget))
		})
		if err != nil {
			return nil, nil, err
		}
		controller.OnNewPeerConnection(func(_ string, e cc.BandwidthEstimator) { estimate = e })
		registry.Add(controller)
		if err = webrtc.ConfigureTWCCHeaderExtensionSender(media, registry); err != nil {
			return nil, nil, err
		}
	}
	receiver, err := report.NewReceiverInterceptor()
	if err != nil {
		return nil, nil, err
	}
	registry.Add(receiver)
	if err = webrtc.ConfigureNackWithOptions(media, registry, []nack.GeneratorOption{nack.GeneratorMaxNacksPerPacket(2)}); err != nil {
		return nil, nil, err
	}
	if err = webrtc.ConfigureTWCCSenderWithOptions(media, registry, twcc.SendInterval(50*time.Millisecond)); err != nil {
		return nil, nil, err
	}
	if err = webrtc.ConfigureStatsInterceptor(registry); err != nil {
		return nil, nil, err
	}
	return registry, func() int {
		if estimate == nil {
			return 0
		}
		return estimate.GetTargetBitrate()
	}, nil
}

// TWCC covers the bundled transport. Either sender may receive its feedback.
func (p *peer) publishBudget() {
	if p.budget == nil {
		return
	}
	last, budget := p.lastBudget.Load(), int64(p.budget())
	if budget > 0 && (budget < last*95/100 || budget > last*105/100) && p.lastBudget.CompareAndSwap(last, budget) {
		emit(map[string]any{"id": p.id, "event": "feedback", "bitrate": budget})
	}
}

// One NACK pair covers the first gap and the following 16 packets.
func burstLoss(pairs []rtcp.NackPair) bool {
	for _, pair := range pairs {
		if 1+bits.OnesCount16(uint16(pair.LostPackets)) >= 3 {
			return true
		}
	}
	return false
}

// The local decoder may alternate requests for several gaps after network repairs.
func staleGap(missing map[uint16]time.Time, pairs []rtcp.NackPair, now time.Time) bool {
	for _, pair := range pairs {
		id := pair.PacketID
		if age := now.Sub(missing[id]); age > 2*time.Second {
			if len(missing) >= 256 {
				clear(missing)
			}
			missing[id] = now
		} else if age >= 220*time.Millisecond {
			return true
		}
	}
	return false
}

func forwardSenderClock(ctx context.Context, ready <-chan struct{}, receiver *webrtc.RTPReceiver, source uint32, sender *webrtc.RTPSender, dest *webrtc.PeerConnection, cname string) {
	for {
		reports, _, err := receiver.ReadRTCP()
		if err != nil {
			return
		}
		for _, msg := range reports {
			sr, ok := msg.(*rtcp.SenderReport)
			if !ok || sr.SSRC != source {
				continue
			}
			select {
			case <-ctx.Done():
				return
			case <-ready:
			}
			encodings := sender.GetParameters().Encodings
			if len(encodings) == 0 {
				continue
			}
			translated := *sr
			translated.SSRC = uint32(encodings[0].SSRC)
			translated.Reports = nil
			_ = dest.WriteRTCP([]rtcp.Packet{&translated, rtcp.NewCNAMESourceDescription(translated.SSRC, cname)})
		}
	}
}
