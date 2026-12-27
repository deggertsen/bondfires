import ExpoModulesCore
import UIKit
import AVKit
import HaishinKit
import AVFoundation
import Foundation
import Network

/// statsSupported=0 zeros: the JS stall watchdog ignores these samples.
/// Single source for the stats payload shape — keep key set in sync with the
/// measured branch in LivePublisher.getStats() and the Kotlin STATS_ZEROS.
private let livePublisherZeroStats: [String: Any] = [
  "bitrateBps": 0,
  "rttMs": 0,
  "droppedFrames": 0,
  "currentFps": 0,
  "statsSupported": 0,
]

struct LivePublisherStartOptions: Record {
  @Field var rtmpsUrl: String = ""
  @Field var streamKey: String = ""
  @Field var width: Int = 720
  @Field var height: Int = 1280
  @Field var fps: Int = 24
  @Field var videoBitrate: Int = 1_500_000
  @Field var audioBitrate: Int = 128_000
  @Field var initialCamera: String = "front"
  /// Non-empty arms the local MP4 backup recorder: the mixer output is also
  /// written to Documents/recordings/<localBackupFileName> for crash/network
  /// failure recovery. Empty (default) disables the backup entirely.
  @Field var localBackupFileName: String = ""
  /// Native safety cap that remains enforceable while React Native is paused.
  @Field var maxDurationSeconds: Int = 0
  /// Android-only mic source knob (MediaRecorder AudioSource name). Accepted
  /// for cross-platform option parity and intentionally unused here — iOS
  /// routes mics through AVAudioSession instead. See
  /// docs/audio-levels-investigation.md.
  @Field var audioSource: String = "voice_communication"
}

public class BondfireLivePublisherModule: Module {
  fileprivate static var currentInstance: BondfireLivePublisherModule?

  public func definition() -> ModuleDefinition {
    Name("BondfireLivePublisher")

    Events("statusChange", "error", "pictureInPictureChange")

    OnCreate {
      BondfireLivePublisherModule.currentInstance = self
      self.installMemoryWarningObserver()
      self.installAudioInterruptionObserver()
    }

    OnDestroy {
      BondfireLivePublisherModule.currentInstance = nil
      self.uninstallMemoryWarningObserver()
      self.uninstallAudioInterruptionObserver()
      self.uninstallThermalStateObserver()
      let publisher = self.publisher
      Task { @MainActor in
        await publisher?.stopWithoutEvent()
      }
    }

    AsyncFunction("isAvailable") { () -> Bool in
      #if targetEnvironment(simulator)
        // No physical camera on simulator
        return false
      #else
        let status = AVCaptureDevice.authorizationStatus(for: .video)
        guard status == .authorized else {
          return false
        }
        let audioStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        guard audioStatus == .authorized else {
          return false
        }
        return await MainActor.run { BondfireLivePublisherModule.hasUsableCamera() }
      #endif
    }

    AsyncFunction("getCameraCount") { () -> Int in
      #if targetEnvironment(simulator)
        return 0
      #else
        return await MainActor.run { BondfireLivePublisherModule.usableCameraCount() }
      #endif
    }

    AsyncFunction("startPreview") { (options: LivePublisherStartOptions) in
      // Camera preview only — nothing is connected or streamed until start() is called.
      let publisher = try await MainActor.run { try self.ensurePublisher() }
      await MainActor.run { BondfireLivePublisherView.current?.attachPreviewIfAvailable() }
      try await publisher.startPreview(options: options)
    }

    // Capture is deliberately separate from RTMP on iOS. The recorder is a
    // MediaMixer output, so it survives Session replacement during reconnects.
    AsyncFunction("startSegmentRecording") { (localId: String, maxDuration: Int) in
      let publisher = try await MainActor.run { try self.ensurePublisher() }
      try await publisher.startSegmentRecording(localId: localId, maxDuration: maxDuration)
    }
    AsyncFunction("stopSegmentRecording") { () -> Int in
      guard let publisher = self.publisher else { throw LivePublisherException(message: "No recording") }
      return try await publisher.stopSegmentRecording()
    }

    AsyncFunction("extractSegmentThumbnail") { (localId: String) -> Bool in
      await SegmentThumbnail.extract(localId: localId)
    }

    AsyncFunction("startCapture") { (options: LivePublisherStartOptions) in
      let publisher = try await MainActor.run { try self.ensurePublisher() }
      await MainActor.run { BondfireLivePublisherView.current?.attachPreviewIfAvailable() }
      let armed = await publisher.startCapture(options: options)
      let sourceView = await MainActor.run { BondfireLivePublisherView.current }
      if let sourceView {
        await publisher.preparePictureInPicture(sourceView: sourceView)
      }
      return ["localBackupArmed": armed]
    }

    AsyncFunction("start") { (options: LivePublisherStartOptions) in
      let publisher = try await MainActor.run { try self.ensurePublisher() }
      await MainActor.run { BondfireLivePublisherView.current?.attachPreviewIfAvailable() }
      await MainActor.run { self.sendEvent("statusChange", ["status": PublisherStatus.connecting.rawValue]) }
      let localBackupArmed = try await publisher.start(options: options)
      let sourceView = await MainActor.run { BondfireLivePublisherView.current }
      if let sourceView {
        await publisher.preparePictureInPicture(sourceView: sourceView)
      }
      self.installThermalStateObserver()
      return ["localBackupArmed": localBackupArmed]
    }

    AsyncFunction("stop") {
      self.uninstallThermalStateObserver()
      let publisher = self.publisher
      self.publisher = nil
      await publisher?.stop()
    }

    AsyncFunction("swapCamera") {
      guard let publisher = self.publisher else {
        throw LivePublisherException(message: "No active publisher to swap camera")
      }
      try await publisher.swapCamera()
    }

    AsyncFunction("setMuted") { (muted: Bool) in
      await self.publisher?.setMuted(muted)
    }

    AsyncFunction("setVideoQuality") { (videoBitrate: Int, fps: Int) in
      guard let publisher = self.publisher else {
        throw LivePublisherException(message: "No active publisher to update")
      }
      return try await publisher.updateVideoQuality(videoBitrate: videoBitrate, fps: fps)
    }

    AsyncFunction("getStats") { () -> [String: Any] in
      if let publisher = self.publisher {
        return await publisher.getStats()
      }
      return livePublisherZeroStats
    }

    // Thermal state — polled from JS during recording. Returns the current
    // ProcessInfo.thermalState level so we can log it as a telemetry breadcrumb.
    AsyncFunction("getThermalState") { () -> [String: Any] in
      let state = ProcessInfo.processInfo.thermalState
      let levelName: String
      switch state {
      case .nominal: levelName = "nominal"
      case .fair: levelName = "fair"
      case .serious: levelName = "serious"
      case .critical: levelName = "critical"
      @unknown default: levelName = "unknown"
      }
      let level: Int
      switch state {
      case .nominal: level = 0
      case .fair: level = 1
      case .serious: level = 2
      case .critical: level = 3
      @unknown default: level = -1
      }
      return ["level": level, "levelName": levelName]
    }

    View(BondfireLivePublisherView.self) {}
  }

  // MARK: - Publisher lifecycle

  fileprivate var publisher: LivePublisher?
  private var memoryWarningObserver: NSObjectProtocol?
  private var audioInterruptionObserver: NSObjectProtocol?
  private var thermalStateObserver: NSObjectProtocol?
  private var pendingCaptureInterruption: (reason: Int?, startedAt: TimeInterval)?

  /// Listen for iOS memory pressure notifications and forward them to JS as
  /// telemetry-only native error events.
  private func installMemoryWarningObserver() {
    guard memoryWarningObserver == nil else { return }
    memoryWarningObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didReceiveMemoryWarningNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      self?.sendEvent("error", [
        "code": "memory_warning",
        "message": "iOS did receive memory warning",
      ])
    }
  }

  private func uninstallMemoryWarningObserver() {
    guard let observer = memoryWarningObserver else { return }
    NotificationCenter.default.removeObserver(observer)
    memoryWarningObserver = nil
  }

  /// Keep listening after the live publisher is torn down so an audio capture
  /// interruption (a call, Siri, another app taking the mic) can still report
  /// when it ended. The capture-session observer belongs to LivePublisher and
  /// is intentionally removed during stop(), but the app-level audio session
  /// survives that teardown.
  private func installAudioInterruptionObserver() {
    guard audioInterruptionObserver == nil else { return }
    audioInterruptionObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: AVAudioSession.sharedInstance(),
      queue: .main
    ) { [weak self] notification in
      guard let self,
            let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            AVAudioSession.InterruptionType(rawValue: rawType) == .ended,
            self.pendingCaptureInterruption?.reason == 2 else {
        return
      }
      self.finishCaptureInterruption()
    }
  }

  private func uninstallAudioInterruptionObserver() {
    guard let observer = audioInterruptionObserver else { return }
    NotificationCenter.default.removeObserver(observer)
    audioInterruptionObserver = nil
    pendingCaptureInterruption = nil
  }

  private func beginCaptureInterruption(reason: Int?) {
    pendingCaptureInterruption = (
      reason: reason,
      startedAt: ProcessInfo.processInfo.systemUptime
    )
  }

  private func finishCaptureInterruption() {
    guard let interruption = pendingCaptureInterruption else { return }
    pendingCaptureInterruption = nil
    var payload: [String: Any] = [
      "code": "capture_interruption_ended",
      "message": "Camera capture interruption ended",
      "elapsedMs": Int(
        max(0, ProcessInfo.processInfo.systemUptime - interruption.startedAt) * 1_000
      ),
    ]
    if let reason = interruption.reason {
      payload["reason"] = reason
    }
    sendEvent("error", payload)
  }

  /// Native thermal auto-stop safety net. JS handles mitigation first (reducing
  /// bitrate/FPS as thermal escalates), but if JS is frozen or the app is about
  /// to be killed by the OS, this observer fires `stop()` at `.critical` to save
  /// the recording before the process dies.
  private func installThermalStateObserver() {
    guard thermalStateObserver == nil else { return }
    thermalStateObserver = NotificationCenter.default.addObserver(
      forName: ProcessInfo.thermalStateDidChangeNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      let state = ProcessInfo.processInfo.thermalState
      if state == .critical {
        self.uninstallThermalStateObserver()
        let publisher = self.publisher
        self.publisher = nil
        Task { @MainActor in
          await publisher?.stop()
        }
      }
    }
  }

  private func uninstallThermalStateObserver() {
    guard let observer = thermalStateObserver else { return }
    NotificationCenter.default.removeObserver(observer)
    thermalStateObserver = nil
  }

  @MainActor
  private func ensurePublisher() throws -> LivePublisher {
    if let publisher = publisher {
      return publisher
    }
    let publisher = LivePublisher(eventHandler: { [weak self] event in
      guard let self else { return }
      switch event {
      case .statusChange(let status):
        self.sendEvent("statusChange", ["status": status])
      case .error(let code, let message):
        self.sendEvent("error", [
          "code": code,
          "message": message,
        ])
      case .captureInterrupted(let reason, let message):
        self.beginCaptureInterruption(reason: reason)
        var payload: [String: Any] = [
          "code": "capture_interrupted",
          "message": message,
        ]
        if let reason {
          payload["reason"] = reason
        }
        self.sendEvent("error", payload)
      case .captureInterruptionEnded:
        self.finishCaptureInterruption()
      case .pictureInPictureChange(let active):
        self.sendEvent("pictureInPictureChange", ["active": active])
      }
    })
    self.publisher = publisher
    return publisher
  }

  // MARK: - Camera availability

  /// Video capture availability, probed on the main actor with the same
  /// wide-angle camera lookups `LivePublisher.startPreview` uses to attach a
  /// camera.
  ///
  /// `AVCaptureDevice.DiscoverySession` was observed to return an empty device
  /// list on every iOS device in production when called from the Expo
  /// background queue (the `AsyncFunction` execution context). That made
  /// `isAvailable()` report `false` for all iOS users, silently forcing them
  /// onto the legacy upload fallback instead of the live recording path.
  /// `AVCaptureDevice.default(...)` on the main actor is the source of truth for
  /// "can we actually open a camera" because the preview path uses that same
  /// lookup before attaching video.
  #if !targetEnvironment(simulator)
  @MainActor
  fileprivate static func hasUsableCamera() -> Bool {
    camera(for: .front) != nil || camera(for: .back) != nil
  }

  @MainActor
  fileprivate static func usableCameraCount() -> Int {
    [AVCaptureDevice.Position.front, .back].reduce(0) { count, position in
      camera(for: position) == nil ? count : count + 1
    }
  }

  @MainActor
  fileprivate static func camera(for position: AVCaptureDevice.Position) -> AVCaptureDevice? {
    AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position)
  }
  #endif
}

// MARK: - Live Publisher Events

/// Wire statuses — keep in sync with NATIVE_PUBLISHER_STATUSES in
/// packages/app/src/store/livePublisherContract.ts and the Kotlin
/// PublisherStatus enum (parity table in the module README).
enum PublisherStatus: String {
  case connecting
  case live
  case reconnecting
  case ended
  case errored
  case streamStoppedUnexpectedly = "stream_stopped_unexpectedly"
  case endpointClosed = "endpoint_closed"
}

enum LivePublisherEvent {
  case statusChange(String)
  case error(String, String)
  case captureInterrupted(Int?, String)
  case captureInterruptionEnded
  case pictureInPictureChange(Bool)
}

// MARK: - Live Publisher

@MainActor
final class LivePublisher {
  private final class PictureInPictureSupport: @unchecked Sendable {
    var isAvailable = false
  }

  // useManualCapture: true gives us explicit control over when capture starts
  private var segmentRecorder: SegmentedRecorder?
  func startSegmentRecording(localId: String, maxDuration: Int) async throws {
    guard segmentRecorder == nil else { throw LivePublisherException(message: "Already recording") }
    guard isCaptureRunning else { throw LivePublisherException(message: "Camera is not ready") }
    // Recorder owns pre-AAC PCM gain; mixer track volume is capped at unity.
    let recorder = try SegmentedRecorder(localId: localId, maxDuration: maxDuration) { [weak self] message in
      Task { @MainActor in self?.eventHandler(.error("segment_capture_failed", message)) }
    }
    segmentRecorder = recorder
    await mixer.addOutput(recorder)
  }
  func stopSegmentRecording() async throws -> Int {
    guard let recorder = segmentRecorder else { throw LivePublisherException(message: "No recording") }
    await mixer.removeOutput(recorder)
    defer { segmentRecorder = nil }
    return try await recorder.stop()
  }

  private let mixer = MediaMixer(multiCamSessionEnabled: false, useManualCapture: true)
  private var session: (any Session)?
  private var sessionURL: URL?
  private var currentOptions: LivePublisherStartOptions?
  private var currentCameraPosition: AVCaptureDevice.Position = .front
  private var isCaptureRunning = false
  private var captureSize = CMVideoDimensions(width: 1920, height: 1080)
  private let eventHandler: (LivePublisherEvent) -> Void
  /// True while stop()/cleanup() is tearing the pipeline down, so health
  /// monitoring never reports an intentional stop as a failure. Mirrors
  /// isStoppingIntentionally in the Android module.
  private var isStopping = false
  /// Polls Session.isConnected while publishing. The HaishinKit Session API
  /// exposes no event stream for disconnects, so without this poll an RTMP
  /// drop mid-recording is completely silent on iOS — the UI stays on "REC"
  /// with a frozen pipeline. Android gets the same signal from isOpenFlow.
  private var connectionMonitorTask: Task<Void, Never>?
  private var durationLimitTask: Task<Void, Never>?
  /// Monitors network path changes while publishing. When the network drops
  /// entirely, or the active interface changes under the RTMP socket, the
  /// safest recovery is the existing `.endpointClosed` terminal path so JS can
  /// finalize the partial recording before the encoder crashes.
  private var pathMonitor: NWPathMonitor?
  private var lastActiveInterfaceTypes: [NWInterface.InterfaceType]?
  private var networkFailureEmitted = false
  private var captureObservers: [NSObjectProtocol] = []
  /// Local MP4 backup recorder (Phase 1, docs/plans/local-backup-recording.md).
  /// Mixer-attached, so it records independently of any RTMP session and keeps
  /// writing through the reconnect path's session rebuilds. Never touches the
  /// stream: every failure is telemetry-only (`backup_failed`).
  private var backupRecorder: HKStreamRecorder?
  private var publishingCaptureInterruptionPending = false
  private var audioRouteChangeObserver: NSObjectProtocol?

  /// MTHKView registered as a mixer output — HaishinKit 2.x preview approach
  private lazy var previewView: MTHKView = {
    let view = MTHKView(frame: .zero)
    view.videoGravity = .resizeAspectFill
    return view
  }()
  private lazy var pictureInPicturePreviewView: MTHKView = {
    let view = MTHKView(frame: .zero)
    view.videoGravity = .resizeAspectFill
    return view
  }()
  private var pictureInPictureCoordinator: RecordingPictureInPictureCoordinator?

  /// The preview UIView exposed to BondfireLivePublisherView
  var cameraPreviewView: UIView { previewView }

  init(eventHandler: @escaping (LivePublisherEvent) -> Void) {
    self.eventHandler = eventHandler
  }

  // MARK: - Preview

  /// Start the capture pipeline (camera, mic, preview view) WITHOUT opening any
  /// network connection. Nothing is streamed or recorded until start() runs.
  func startPreview(options: LivePublisherStartOptions) async throws {
    currentOptions = options

    if isCaptureRunning {
      return
    }

    let position: AVCaptureDevice.Position = options.initialCamera == "back" ? .back : .front
    currentCameraPosition = position

    // This publisher owns the session mode, headset priority, and built-in mic
    // preference. Do not let capture startup/camera changes overwrite them.
    await mixer.configuration { session in
      session.automaticallyConfiguresApplicationAudioSession = false
    }
    setupAudioSession()
    addCaptureObservers()

    // Select the sensor format before capture begins, not just the RTMP bitrate.
    await mixer.setSessionPreset(.hd1280x720)
    await mixer.addOutput(previewView)

    guard let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position) else {
      emitError("camera_not_found", "No camera for position: \(position == .back ? "back" : "front")")
      throw LivePublisherException(message: "No camera for position: \(position == .back ? "back" : "front")")
    }
    do {
      if position == .front {
        try await mixer.attachVideo(camera, track: 0) { videoUnit in
          videoUnit.isVideoMirrored = true
        }
      } else {
        try await mixer.attachVideo(camera, track: 0)
      }
    } catch {
      emitError("attachCamera_failed", error.localizedDescription)
    }

    if let audioDevice = AVCaptureDevice.default(for: .audio) {
      do {
        try await mixer.attachAudio(audioDevice)
      } catch {
        emitError("attachAudio_failed", error.localizedDescription)
      }
    } else {
      emitError("no_mic", "No audio input device found.")
    }

    await mixer.startRunning()

    captureSize = resolveCameraVideoSize(
      camera,
      fallbackWidth: options.width,
      fallbackHeight: options.height
    )

    // Cap capture fps at the display refresh rate, never exceed requested fps.
    let maxFps = UIScreen.main.maximumFramesPerSecond
    let captureFps = min(Float64(options.fps), Float64(maxFps > 0 ? maxFps : 30))
    await mixer.setFrameRate(captureFps)

    isCaptureRunning = true
  }

  /// Prepare video-call PiP while the app is still foregrounded. On supported
  /// devices iOS starts it automatically as the creator switches apps; the
  /// visible floating camera window is what authorizes multitasking capture.
  func preparePictureInPicture(sourceView: UIView) async {
    guard #available(iOS 16.0, *) else { return }
    guard pictureInPictureCoordinator == nil else { return }
    guard AVPictureInPictureController.isPictureInPictureSupported() else { return }

    let support = PictureInPictureSupport()
    await mixer.configuration { session in
      support.isAvailable = session.isMultitaskingCameraAccessSupported
      if support.isAvailable {
        session.isMultitaskingCameraAccessEnabled = true
      }
    }
    guard support.isAvailable else { return }

    await mixer.addOutput(pictureInPicturePreviewView)
    pictureInPictureCoordinator = RecordingPictureInPictureCoordinator(
      sourceView: sourceView,
      previewView: pictureInPicturePreviewView,
      onStateChange: { [weak self] active in
        self?.eventHandler(.pictureInPictureChange(active))
      }
    )
  }

  // MARK: - Start

  func startCapture(options: LivePublisherStartOptions) async -> Bool {
    do {
      if !isCaptureRunning {
        try await startPreview(options: options)
      }
    } catch {
      emitError("backup_failed", "Failed to start capture: \(error.localizedDescription)")
      return false
    }
    currentOptions = options
    guard !options.localBackupFileName.isEmpty else { return false }
    let armed = await armBackupRecorder(fileName: options.localBackupFileName)
    if armed {
      scheduleDurationLimit(options.maxDurationSeconds)
    }
    return armed
  }

  func start(options: LivePublisherStartOptions) async throws -> Bool {
    // Reuse the running capture pipeline when startPreview() already ran.
    if !isCaptureRunning {
      try await startPreview(options: options)
    }
    currentOptions = options

    let urlString: String
    if options.rtmpsUrl.hasSuffix("/") {
      urlString = options.rtmpsUrl + options.streamKey
    } else {
      urlString = options.rtmpsUrl + "/" + options.streamKey
    }

    guard let url = URL(string: urlString) else {
      emitError("invalid_url", "Could not parse RTMPS URL: \(urlString)")
      emitStatusChange(.errored)
      throw LivePublisherException(message: "Could not parse RTMPS URL")
    }

    connectionMonitorTask?.cancel()
    connectionMonitorTask = nil
    stopNetworkMonitor()

    // HaishinKit 2.x resolves a URL scheme to a Session via factories that
    // must be registered first; without this, build() throws .notFound. The
    // factory's register() is idempotent, so calling it on every start() is
    // safe and keeps the registration colocated with its only use.
    await SessionBuilderFactory.shared.register(RTMPSessionFactory())

    // HaishinKit's RTMP stream owns the encoder tasks fed by MediaMixer. Keep
    // that stream attached across a transport handoff and reconnect its
    // Session in place. Replacing the Session creates a fresh encoder output;
    // in production those replacement streams completed the RTMP publish
    // handshake but never consumed another mixer sample.
    let isReconnect = session != nil && sessionURL == url
    let activeSession: any Session
    if let existingSession = session, sessionURL == url {
      if await existingSession.isConnected {
        try? await existingSession.close()
      }
      activeSession = existingSession
    } else {
      if let oldSession = session {
        await mixer.removeOutput(oldSession.stream)
        try? await oldSession.close()
      }

      // build() returns (any Session)? — guard-unwrap required
      do {
        guard let built = try await SessionBuilderFactory.shared.make(url).build() else {
          emitError("session_build_failed", "Session builder returned nil for URL: \(urlString)")
          emitStatusChange(.errored)
          throw LivePublisherException(message: "Session builder returned nil")
        }
        activeSession = built
      } catch let e as LivePublisherException {
        throw e
      } catch {
        emitError("session_build_failed", "Failed to build RTMP session: \(error.localizedDescription)")
        emitStatusChange(.errored)
        throw LivePublisherException(message: "Failed to build RTMP session: \(error.localizedDescription)")
      }
      session = activeSession
      sessionURL = url

      // Wire the stream output into the already-running mixer once. It stays
      // attached until cleanup or a genuinely different ingest URL replaces it.
      await mixer.addOutput(activeSession.stream)
    }

    var videoSettings = await activeSession.stream.videoSettings
    videoSettings.bitRate = options.videoBitrate
    // The mixer emits portrait frames (matching the preview), but
    // activeFormat reports the sensor's landscape dimensions. Encode in
    // portrait orientation so HaishinKit's default .trim scaling doesn't
    // center-crop a portrait frame into a landscape target, which makes the
    // recording look zoomed in even though the preview is correct.
    let shortSide = Int(min(captureSize.width, captureSize.height))
    let longSide = Int(max(captureSize.width, captureSize.height))
    videoSettings.videoSize = CGSize(width: shortSide, height: longSide)
    await activeSession.stream.setVideoSettings(videoSettings)

    var audioSettings = await activeSession.stream.audioSettings
    audioSettings.bitRate = options.audioBitrate
    await activeSession.stream.setAudioSettings(audioSettings)

    let reconnectByteBaseline: Int? = if isReconnect,
                                         let rtmpStream = await activeSession.stream as? RTMPStream {
      (await rtmpStream.info).byteCount
    } else {
      nil
    }

    do {
      try await activeSession.connect(.ingest)
    } catch {
      emitError("connection_failed", "RTMP connection failed: \(error.localizedDescription)")
      emitStatusChange(.errored)
      throw LivePublisherException(message: "RTMP connection failed: \(error.localizedDescription)")
    }

    // A successful RTMP publish response proves only that Mux accepted the
    // transport. Reconnect is successful only after this same stream emits
    // encoded media again; otherwise JS would log success and wait ~30s for
    // Mux to kill an empty asset before repeating forever.
    if let reconnectByteBaseline,
       !(await waitForReconnectMedia(
         session: activeSession,
         byteBaseline: reconnectByteBaseline
       )) {
      try? await activeSession.close()
      emitError("reconnect_no_media", "RTMP reconnect opened but produced no encoded media")
      emitStatusChange(.errored)
      throw LivePublisherException(message: "RTMP reconnect produced no encoded media")
    }

    // Capture may already have been armed by startCapture() before RTMP. The
    // identity guard keeps reconnects and legacy callers idempotent.
    let localBackupArmed = if options.localBackupFileName.isEmpty {
      false
    } else {
      await armBackupRecorder(fileName: options.localBackupFileName)
    }

    emitStatusChange(.live)
    startConnectionMonitor()
    startNetworkMonitor()
    scheduleDurationLimit(options.maxDurationSeconds)
    return localBackupArmed
  }

  private func waitForReconnectMedia(
    session: any Session,
    byteBaseline: Int
  ) async -> Bool {
    guard let rtmpStream = await session.stream as? RTMPStream else { return false }
    let deadline = Date().addingTimeInterval(6)
    let minimumEncodedBytes = 16 * 1024

    while Date() < deadline {
      guard await session.isConnected else { return false }
      let info = await rtmpStream.info
      if info.byteCount - byteBaseline >= minimumEncodedBytes {
        return true
      }
      try? await Task.sleep(nanoseconds: 200_000_000)
    }
    return false
  }

  // MARK: - Local backup recording

  /// Documents/recordings/ — must stay in sync with the JS path
  /// (expo-file-system `documentDirectory` + 'recordings/') used by
  /// useLivePublisher and localBackupSweep.
  private static func backupRecordingsDirectory() -> URL {
    FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("recordings", isDirectory: true)
  }

  /// Start the crash-survivable local MP4 backup for this session.
  ///
  /// Reconnect interaction: start() is re-entered by the reconnect path, which
  /// detaches and closes the RTMP session — but the recorder is attached to
  /// the MediaMixer, not the session, so it must survive that rebuild. If it
  /// is already recording we leave it exactly as is: no re-arm, no restart.
  ///
  /// Failures must never break the stream: everything is wrapped and surfaced
  /// as a telemetry-only `backup_failed` error event (same pattern as
  /// `memory_warning` — see useLivePublisher's error listener).
  private func armBackupRecorder(fileName: String) async -> Bool {
    if let recorder = backupRecorder, await recorder.isRecording {
      return true
    }
    var attemptedFileURL: URL?
    do {
      let directory = Self.backupRecordingsDirectory()
      // HKStreamRecorder does not create directories itself.
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      let fileURL = directory.appendingPathComponent(fileName)
      attemptedFileURL = fileURL
      // A stale file with this name belongs to a dead arm attempt (the launch
      // sweep owns finished sessions); startRecording throws
      // fileAlreadyExists otherwise.
      if FileManager.default.fileExists(atPath: fileURL.path) {
        try FileManager.default.removeItem(at: fileURL)
      }
      let recorder = backupRecorder ?? HKStreamRecorder()
      backupRecorder = recorder
      // Fragmented writing (>=10s) keeps the file playable after a hard kill
      // mid-recording — the whole point of the backup.
      await recorder.setMovieFragmentInterval(10)
      // addOutput is identity-guarded in MediaMixer, so re-adding a reused
      // recorder instance is a no-op.
      await mixer.addOutput(recorder)
      var backupSettings = HKStreamRecorder.defaultSettings
      backupSettings[.video] = [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: Int(min(captureSize.width, captureSize.height)),
        AVVideoHeightKey: Int(max(captureSize.width, captureSize.height)),
        AVVideoCompressionPropertiesKey: [
          AVVideoAverageBitRateKey: 1_500_000,
          AVVideoExpectedSourceFrameRateKey: 24
        ]
      ]
      try await recorder.startRecording(fileURL, settings: backupSettings)
      return true
    } catch {
      if let recorder = backupRecorder {
        backupRecorder = nil
        await mixer.removeOutput(recorder)
      }
      if let attemptedFileURL {
        try? FileManager.default.removeItem(at: attemptedFileURL)
      }
      emitError("backup_failed", "Failed to arm local backup recording: \(error.localizedDescription)")
      return false
    }
  }

  /// Detach and finalize the backup recorder. Only stop()/cleanup() may call
  /// this — the reconnect path must leave the recorder running.
  private func stopBackupRecorder() async {
    guard let recorder = backupRecorder else { return }
    backupRecorder = nil
    await mixer.removeOutput(recorder)
    do {
      _ = try await recorder.stopRecording()
    } catch {
      // invalidState when arming never completed; otherwise the fragmented
      // file is already crash-consistent on disk. Telemetry-only.
      emitError("backup_failed", "Failed to finalize local backup recording: \(error.localizedDescription)")
    }
  }

  // MARK: - Health monitoring

  /// Detect a dropped RTMP connection while publishing. The JS side already
  /// handles "endpoint_closed" by finalizing the partial recording, so this
  /// converts a silent freeze into a graceful auto-stop-and-save.
  private func startConnectionMonitor() {
    connectionMonitorTask?.cancel()
    connectionMonitorTask = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 3_000_000_000)
        guard let self, !Task.isCancelled else { return }
        guard let session = self.session, !self.isStopping else { return }
        let connected = await session.isConnected
        if Task.isCancelled || self.isStopping || self.session == nil { return }
        if !connected {
          self.emitStatusChange(.endpointClosed)
          return
        }
      }
    }
  }

  private func scheduleDurationLimit(_ maxDurationSeconds: Int) {
    guard maxDurationSeconds > 0, durationLimitTask == nil else { return }
    durationLimitTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(maxDurationSeconds) * 1_000_000_000)
      guard let self, !Task.isCancelled, !self.isStopping, self.isCaptureRunning else { return }
      self.durationLimitTask = nil
      self.emitStatusChange(.ended)
      await self.cleanup()
    }
  }

  /// Start an `NWPathMonitor` to detect network path changes while publishing.
  /// On total loss or active interface change, emit `.endpointClosed` once so
  /// JS finalizes the partial recording instead of attempting a risky RTMP
  /// reconnect mid-encode.
  private func startNetworkMonitor() {
    stopNetworkMonitor()
    networkFailureEmitted = false
    let monitor = NWPathMonitor()
    monitor.pathUpdateHandler = { [weak self] path in
      Task { @MainActor [weak self] in
        guard let self else { return }
        guard self.session != nil, !self.isStopping, !self.networkFailureEmitted else {
          return
        }

        guard path.status == .satisfied else {
          self.emitNetworkFailure()
          return
        }

        let currentTypes = self.activeInterfaceTypes(for: path)
        guard !currentTypes.isEmpty else {
          return
        }

        if let previousTypes = self.lastActiveInterfaceTypes, previousTypes != currentTypes {
          self.emitNetworkFailure()
          return
        }

        self.lastActiveInterfaceTypes = currentTypes
      }
    }
    monitor.start(queue: DispatchQueue.main)
    pathMonitor = monitor
  }

  private func stopNetworkMonitor() {
    pathMonitor?.cancel()
    pathMonitor = nil
    lastActiveInterfaceTypes = nil
    networkFailureEmitted = false
  }

  private func activeInterfaceTypes(for path: NWPath) -> [NWInterface.InterfaceType] {
    [.wifi, .cellular, .wiredEthernet, .loopback, .other].filter { path.usesInterfaceType($0) }
  }

  private func emitNetworkFailure() {
    guard !networkFailureEmitted else {
      return
    }
    networkFailureEmitted = true
    emitStatusChange(.endpointClosed)
  }

  /// Surface capture-session interruptions (phone call, Slide Over, thermal
  /// shutdown, camera grabbed by another app) and runtime errors while
  /// publishing. Without these observers the preview freezes with no event,
  /// the UI stays on "REC", and nothing is saved.
  private func addCaptureObservers() {
    guard captureObservers.isEmpty else { return }
    let center = NotificationCenter.default

    captureObservers.append(center.addObserver(
      forName: AVCaptureSession.wasInterruptedNotification,
      object: nil,
      queue: .main
    ) { [weak self] notification in
      let reasonValue =
        (notification.userInfo?[AVCaptureSessionInterruptionReasonKey] as? NSNumber)?.intValue
      Task { @MainActor [weak self] in
        guard let self, self.isCaptureRunning, !self.isStopping else { return }
        // Preview-only interruptions (no session yet) resume automatically
        // when the interruption ends; only a publishing pipeline needs to
        // fail fast so the partial recording gets finalized.
        guard self.session != nil else { return }
        guard !self.publishingCaptureInterruptionPending else { return }
        self.publishingCaptureInterruptionPending = true
        self.eventHandler(.captureInterrupted(
          reasonValue,
          "Camera capture was interrupted"
        ))
      }
    })

    // This is the direct signal for camera/background/system-pressure
    // interruptions that end before teardown. Audio interruptions also have
    // an app-level AVAudioSession observer in the module so their end event is
    // not lost when stop() removes these capture observers.
    captureObservers.append(center.addObserver(
      forName: AVCaptureSession.interruptionEndedNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, self.publishingCaptureInterruptionPending else { return }
        self.publishingCaptureInterruptionPending = false
        self.eventHandler(.captureInterruptionEnded)
      }
    })

    captureObservers.append(center.addObserver(
      forName: AVCaptureSession.runtimeErrorNotification,
      object: nil,
      queue: .main
    ) { [weak self] notification in
      let errorDescription =
        (notification.userInfo?[AVCaptureSessionErrorKey] as? NSError)?.localizedDescription
      Task { @MainActor [weak self] in
        guard let self, self.isCaptureRunning, !self.isStopping else { return }
        self.emitError(
          "capture_runtime_error",
          errorDescription ?? "Camera capture hit a runtime error"
        )
      }
    })
  }

  private func removeCaptureObservers() {
    for observer in captureObservers {
      NotificationCenter.default.removeObserver(observer)
    }
    captureObservers = []
    publishingCaptureInterruptionPending = false
  }

  private func resolveCameraVideoSize(
    _ camera: AVCaptureDevice,
    fallbackWidth: Int,
    fallbackHeight: Int
  ) -> CMVideoDimensions {
    let dimensions = camera.activeFormat.formatDescription.dimensions
    if dimensions.width > 0 && dimensions.height > 0 {
      return dimensions
    }

    if fallbackWidth > 0 && fallbackHeight > 0 {
      return CMVideoDimensions(width: Int32(fallbackWidth), height: Int32(fallbackHeight))
    }

    return CMVideoDimensions(width: 1920, height: 1080)
  }

  // MARK: - Stop

  func stop() async {
    emitStatusChange(.ended)
    await cleanup()
  }

  func stopWithoutEvent() async {
    await cleanup()
  }

  private func cleanup() async {
    isStopping = true
    durationLimitTask?.cancel()
    durationLimitTask = nil
    connectionMonitorTask?.cancel()
    connectionMonitorTask = nil
    stopNetworkMonitor()
    removeCaptureObservers()
    removeAudioRouteChangeObserver()
    pictureInPictureCoordinator?.invalidate()
    pictureInPictureCoordinator = nil
    await mixer.removeOutput(pictureInPicturePreviewView)
    // Finalize the backup file while the mixer is still running so the last
    // fragment lands before capture tears down.
    await stopBackupRecorder()
    do {
      try await session?.close()
    } catch {
      // Best effort close
    }
    if segmentRecorder != nil { _ = try? await stopSegmentRecording() }
    await mixer.stopRunning()
    do {
      try await mixer.attachAudio(nil)
      try await mixer.attachVideo(nil, track: 0)
    } catch {
      // Best effort detach
    }
    tearDownAudioSession()
    session = nil
    sessionURL = nil
    currentOptions = nil
    isCaptureRunning = false
    isStopping = false
  }

  // MARK: - Swap Camera

  /// Throws on failure instead of emitting an `error` event. The error event
  /// path is reserved for fatal publisher failures — useLivePublisher escalates
  /// it to livePublishActions.fail(), which would tear down the whole session
  /// state over a non-fatal swap failure. Throwing rejects the JS promise so
  /// toggleLiveFacing can show its "Switch Camera Failed" alert and keep
  /// recording on the current camera. Matches the Android Coroutine behavior.
  func swapCamera() async throws {
    let newPosition: AVCaptureDevice.Position = currentCameraPosition == .front ? .back : .front
    let positionLabel = newPosition == .back ? "back" : "front"
    guard let camera = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: newPosition) else {
      throw LivePublisherException(message: "Could not find camera at position \(positionLabel)")
    }

    do {
      try await mixer.attachVideo(camera, track: 0) { videoUnit in
        videoUnit.isVideoMirrored = newPosition == .front
      }
      currentCameraPosition = newPosition
      selectCameraMicrophoneDataSource(AVAudioSession.sharedInstance())
    } catch {
      throw LivePublisherException(message: "Camera swap to \(positionLabel) failed: \(error.localizedDescription)")
    }
  }

  // MARK: - Mute

  func setMuted(_ muted: Bool) async {
    var audioSettings = await mixer.audioMixerSettings
    audioSettings.isMuted = muted
    await mixer.setAudioMixerSettings(audioSettings)
  }

  // MARK: - Thermal Mitigation

  /// Update video encoder bitrate and frame rate without reconnecting. Called
  /// from `setVideoQuality` AsyncFunction when the JS thermal mitigation ladder
  /// reacts to rising device temperatures.
  func updateVideoQuality(videoBitrate: Int, fps: Int) async throws -> [String: Any] {
    guard let session = session else {
      throw LivePublisherException(message: "No active RTMP session to update")
    }

    var videoSettings = await session.stream.videoSettings
    videoSettings.bitRate = videoBitrate
    await session.stream.setVideoSettings(videoSettings)

    let maxFps = UIScreen.main.maximumFramesPerSecond
    let captureFps = min(Float64(fps), Float64(maxFps > 0 ? maxFps : 30))
    await mixer.setFrameRate(captureFps)

    // Resolving only after both awaits is the native acknowledgement that the
    // bridge call completed. These are configured values, not hardware
    // measurements: HaishinKit does not surface VideoToolbox option failures.
    let configuredSettings = await session.stream.videoSettings
    let configuredFps = await mixer.frameRate
    return [
      "configuredVideoBitrate": configuredSettings.bitRate,
      "configuredFps": Int(configuredFps.rounded()),
      "fpsChangeSupported": true,
    ]
  }

  // MARK: - Stats

  /// Real throughput stats while publishing. The Session protocol only
  /// exposes `any HKStream`, but the RTMP implementation is an RTMPStream
  /// actor with per-second byte counts and encoder FPS — downcast to reach
  /// them. The JS stall watchdog uses bitrateBps==0 (after having seen
  /// nonzero) to detect a frozen encoder that the connection poll misses.
  func getStats() async -> [String: Any] {
    // statsSupported=0 zeros are ignored by the JS stall watchdog;
    // statsSupported=1 marks bitrateBps as a real measurement.
    var stats = livePublisherZeroStats
    let input = AVAudioSession.sharedInstance().currentRoute.inputs.first
    stats["audioRoute"] = routeName(for: input)
    if let input, input.portType == .builtInMic {
      stats["micDataSource"] = input.selectedDataSource.map {
        CameraMicrophoneDataSource($0).orientation.rawValue
      } ?? "none"
    }
    if let recorder = segmentRecorder {
      for (key, value) in recorder.audioStats() { stats[key] = value }
      stats["micMuted"] = (await mixer.audioMixerSettings).isMuted
    }
    guard let session else {
      return stats
    }
    // `Session.stream` is actor-isolated, so the access must be awaited
    // (mirrors the awaited stream access in start()).
    guard let rtmpStream = await session.stream as? RTMPStream else {
      return stats
    }

    let info = await rtmpStream.info
    let fps = await rtmpStream.currentFPS
    stats["bitrateBps"] = info.currentBytesPerSecond * 8
    stats["currentFps"] = Int(fps)
    stats["statsSupported"] = 1
    return stats
  }

  // MARK: - Audio Session

  private func setupAudioSession() {
    let audioSession = AVAudioSession.sharedInstance()
    do {
      try audioSession.setCategory(.playAndRecord, mode: .videoRecording, options: [.defaultToSpeaker, .allowBluetooth])
      try audioSession.setActive(true)
      installAudioRouteChangeObserver()
      routeToPreferredAudioInput(audioSession)
    } catch {
      emitError("audio_session_failed", error.localizedDescription)
    }
  }

  private func installAudioRouteChangeObserver() {
    guard audioRouteChangeObserver == nil else { return }
    let audioSession = AVAudioSession.sharedInstance()
    audioRouteChangeObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.routeChangeNotification,
      object: audioSession,
      queue: .main
    ) { [weak self] notification in
      guard let rawReason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
            let reason = AVAudioSession.RouteChangeReason(rawValue: rawReason) else {
        return
      }

      switch reason {
      case .newDeviceAvailable, .oldDeviceUnavailable, .routeConfigurationChange:
        Task { @MainActor [weak self] in
          guard let self, !self.isStopping, self.audioRouteChangeObserver != nil else { return }
          self.routeToPreferredAudioInput(audioSession)
        }
      default:
        break
      }
    }
  }

  private func removeAudioRouteChangeObserver() {
    guard let observer = audioRouteChangeObserver else { return }
    NotificationCenter.default.removeObserver(observer)
    audioRouteChangeObserver = nil
  }

  private func tearDownAudioSession() {
    let audioSession = AVAudioSession.sharedInstance()
    // The shared session outlives this publisher, including its input preferences.
    if let input = audioSession.availableInputs?.first(where: { $0.portType == .builtInMic }),
       input.preferredDataSource != nil {
      try? input.setPreferredDataSource(nil)
    }
    try? audioSession.setPreferredInput(nil)
    try? audioSession.setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func routeToPreferredAudioInput(_ audioSession: AVAudioSession) {
    let availableInputs = audioSession.availableInputs ?? []
    let preferredInput = availableInputs.first(where: isBluetoothInput)
      ?? availableInputs.first(where: isWiredInput)
      ?? availableInputs.first(where: { $0.portType == .builtInMic })

    do {
      if audioSession.preferredInput?.uid != preferredInput?.uid {
        try audioSession.setPreferredInput(preferredInput)
      }
    } catch {
      // A device can disappear between availableInputs and setPreferredInput.
      // Keep capture running on the route AVAudioSession actually chose.
    }
    // Also runs when a headset disconnects or a pending route becomes active.
    selectCameraMicrophoneDataSource(audioSession)
  }

  private func selectCameraMicrophoneDataSource(_ audioSession: AVAudioSession) {
    // Do not touch a headset route, including one whose preferred input is still
    // being applied. This changes only the built-in port's data source, not input priority.
    guard audioSession.preferredInput == nil || audioSession.preferredInput?.portType == .builtInMic,
          let input = audioSession.currentRoute.inputs.first,
          input.portType == .builtInMic else { return }
    let sources = input.dataSources ?? []
    let index = cameraMicrophoneDataSourceIndex(
      in: sources.map { CameraMicrophoneDataSource($0) },
      cameraIsFront: currentCameraPosition == .front
    )
    // nil releases a previous camera's preference when no matching source exists.
    let source = index.map { sources[$0] }
    // Compare the requested preference, not the actual selection: iOS may choose
    // another source. Retrying on its route notification would reconfigure again.
    guard input.preferredDataSource?.dataSourceID != source?.dataSourceID else { return }
    do {
      try input.setPreferredDataSource(source)
    } catch {
      // Unsupported or disappearing sources are non-fatal; retain the system route.
    }
  }

  private func isBluetoothInput(_ input: AVAudioSessionPortDescription) -> Bool {
    switch input.portType {
    case .bluetoothHFP, .bluetoothLE, .carAudio:
      return true
    default:
      return false
    }
  }

  private func isWiredInput(_ input: AVAudioSessionPortDescription) -> Bool {
    switch input.portType {
    case .headsetMic, .usbAudio, .lineIn:
      return true
    default:
      return false
    }
  }

  private func routeName(for input: AVAudioSessionPortDescription?) -> String {
    guard let input else { return "builtin" }
    if isBluetoothInput(input) {
      return "bluetooth"
    }
    if isWiredInput(input) {
      return "wired"
    }
    return "builtin"
  }

  // MARK: - Event emission

  private func emitStatusChange(_ status: PublisherStatus) {
    eventHandler(.statusChange(status.rawValue))
  }

  private func emitError(_ code: String, _ message: String) {
    eventHandler(.error(code, message))
  }
}

// MARK: - Recording Picture in Picture

@available(iOS 15.0, *)
@MainActor
final class RecordingPictureInPictureCoordinator: NSObject,
  @preconcurrency AVPictureInPictureControllerDelegate {
  private let contentViewController = AVPictureInPictureVideoCallViewController()
  private let onStateChange: (Bool) -> Void
  private var didEnterBackgroundObserver: NSObjectProtocol?
  private var pictureInPictureController: AVPictureInPictureController?

  init(
    sourceView: UIView,
    previewView: UIView,
    onStateChange: @escaping (Bool) -> Void
  ) {
    self.onStateChange = onStateChange
    super.init()

    contentViewController.preferredContentSize = CGSize(width: 9, height: 16)
    contentViewController.view.backgroundColor = .black
    previewView.removeFromSuperview()
    previewView.frame = contentViewController.view.bounds
    previewView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    contentViewController.view.addSubview(previewView)

    let contentSource = AVPictureInPictureController.ContentSource(
      activeVideoCallSourceView: sourceView,
      contentViewController: contentViewController
    )
    let controller = AVPictureInPictureController(contentSource: contentSource)
    controller.delegate = self
    controller.canStartPictureInPictureAutomaticallyFromInline = true
    pictureInPictureController = controller

    // `willResignActive` also fires for Control Center, call banners, and
    // permission sheets. Start explicitly only after true background entry;
    // the automatic flag remains the primary system transition path.
    didEnterBackgroundObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let controller = self?.pictureInPictureController,
              controller.isPictureInPicturePossible,
              !controller.isPictureInPictureActive else {
          return
        }
        controller.startPictureInPicture()
      }
    }
  }

  func invalidate() {
    if let observer = didEnterBackgroundObserver {
      NotificationCenter.default.removeObserver(observer)
      didEnterBackgroundObserver = nil
    }
    if pictureInPictureController?.isPictureInPictureActive == true {
      pictureInPictureController?.stopPictureInPicture()
    }
    pictureInPictureController?.delegate = nil
    pictureInPictureController = nil
    onStateChange(false)
  }

  func pictureInPictureControllerDidStartPictureInPicture(
    _ pictureInPictureController: AVPictureInPictureController
  ) {
    onStateChange(true)
  }

  func pictureInPictureControllerDidStopPictureInPicture(
    _ pictureInPictureController: AVPictureInPictureController
  ) {
    onStateChange(false)
  }

  func pictureInPictureController(
    _ pictureInPictureController: AVPictureInPictureController,
    failedToStartPictureInPictureWithError error: Error
  ) {
    onStateChange(false)
  }

  func pictureInPictureController(
    _ pictureInPictureController: AVPictureInPictureController,
    restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void
  ) {
    completionHandler(true)
  }
}

// MARK: - Live Publisher View

final class BondfireLivePublisherView: ExpoView {
  /// The most recently mounted preview view, so the module can re-attach the
  /// camera preview when the publisher is created after the view mounts.
  static weak var current: BondfireLivePublisherView?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    backgroundColor = UIColor.black
    Self.current = self
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      Self.current = self
    }
    attachPreviewIfAvailable()
  }

  func attachPreviewIfAvailable() {
    guard let module = BondfireLivePublisherModule.currentInstance,
          let publisher = module.publisher else {
      return
    }
    let previewView = publisher.cameraPreviewView
    if previewView.superview != self {
      previewView.removeFromSuperview()
      addSubview(previewView)
      previewView.frame = bounds
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    for subview in subviews {
      subview.frame = bounds
    }
  }
}

// MARK: - Exception

final class LivePublisherException: Exception {
  // Not `message`: expo-modules-core 58 defines `Exception.message` (the JS
  // error text, derived from `reason`).
  let detail: String

  init(message: String) {
    detail = message
    super.init()
  }

  override var reason: String {
    detail
  }
}
