import CoreAudio
import Foundation

struct Failure: Error, CustomStringConvertible {
  let description: String
  init(_ text: String) { description = text }
}

func check(_ status: OSStatus, _ operation: String) throws {
  guard status == noErr else { throw Failure("\(operation) failed (OSStatus \(status))") }
}

func address(
  _ selector: AudioObjectPropertySelector,
  scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(
    mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

func read<T>(
  _ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T,
  scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
) throws -> T {
  var property = address(selector, scope: scope)
  var value = initial
  var size = UInt32(MemoryLayout<T>.size)
  try withUnsafeMutablePointer(to: &value) {
    try check(
      AudioObjectGetPropertyData(object, &property, 0, nil, &size, $0), "Read audio property")
  }
  return value
}

let system = AudioObjectID(kAudioObjectSystemObject)

func audioProcesses(where matches: (AudioObjectID, Int32) throws -> Bool) -> Set<AudioObjectID> {
  var list = address(kAudioHardwarePropertyProcessObjectList)
  var size: UInt32 = 0
  AudioObjectGetPropertyDataSize(system, &list, 0, nil, &size)
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(system, &list, 0, nil, &size, &ids) == noErr else { return [] }
  return Set(
    ids.filter { (try? matches($0, read($0, kAudioProcessPropertyPID, Int32(0)))) ?? false })
}

struct Target {
  let simulator: Int32
  let udid: String
  let bundleID: String?

  func processes() -> Set<AudioObjectID> {
    audioProcesses { process, pid in
      guard contains(pid) else { return false }
      guard let bundleID else { return true }
      let id = try read(process, kAudioProcessPropertyBundleID, nil as Unmanaged<CFString>?)
      // The last two play web views and system sounds for every app.
      return [bundleID, "com.apple.WebKit.GPU", "systemsoundserver-simd"]
        .contains(id?.takeRetainedValue() as String?)
    }
  }

  /// Every process of a simulator is a child of its launchd_sim, until a debugger takes it over.
  /// The app still runs from the folder of the simulator then.
  private func contains(_ pid: Int32) -> Bool {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return false }
    if info.pbi_ppid == UInt32(simulator) { return true }
    var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    proc_pidpath(pid, &path, UInt32(MAXPATHLEN))
    return String(cString: path).contains("/\(udid)/")
  }
}

/// Silence that every tapped process is added to. Only `queue` may touch the samples.
final class Mix {
  let rate: Double
  let capacity: Int
  let samples: UnsafeMutablePointer<Float>
  let start = AudioGetCurrentHostTime()
  let startedAt = Date()
  let queue = DispatchQueue(label: "com.swmansion.argent.audio-tap", qos: .userInteractive)
  var droppedFrames = 0
  var problem: String?

  init(rate: Double, seconds: Double) {
    self.rate = rate
    capacity = Int((seconds * rate).rounded())
    samples = .allocate(capacity: capacity * 2)
    samples.initialize(repeating: 0, count: capacity * 2)
  }
  deinit { samples.deallocate() }

  func frame(at hostTime: UInt64) -> Int {
    let nanos = Double(AudioConvertHostTimeToNanos(hostTime > start ? hostTime - start : 0))
    return Int((nanos / 1e9 * rate).rounded())
  }
}

/// One tapped process. macOS rejects adding a process to a live tap, so each has its own.
final class Source {
  private let mix: Mix
  private let joinedLate: Bool
  private var tap = AudioObjectID(kAudioObjectUnknown)
  private var device = AudioObjectID(kAudioObjectUnknown)
  private var io: AudioDeviceIOProcID?
  private var frame = 0
  private var nextSample: Double?

  init(process: AudioObjectID, mix: Mix, joinedLate: Bool) throws {
    self.mix = mix
    self.joinedLate = joinedLate
    do { try open(process) } catch {
      close()
      throw error
    }
  }

  private func open(_ process: AudioObjectID) throws {
    let description = CATapDescription(stereoMixdownOfProcesses: [process])
    description.name = "Argent audio"
    description.uuid = UUID()
    description.isPrivate = true
    // Unmuted, the level would depend on the volume of the simulator, which can be zero.
    description.muteBehavior = .mutedWhenTapped
    #if compiler(>=6.2)
      // Restoring goes by bundle ID, which another simulator can share.
      if #available(macOS 26, *) { description.isProcessRestoreEnabled = false }
    #endif
    try check(AudioHardwareCreateProcessTap(description, &tap), "Create process tap")

    let settings: [String: Any] = [
      kAudioAggregateDeviceNameKey: "Argent private audio input",
      kAudioAggregateDeviceUIDKey: UUID().uuidString,
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceTapAutoStartKey: false,
      kAudioAggregateDeviceTapListKey: [
        [
          kAudioSubTapUIDKey: description.uuid.uuidString,
          kAudioSubTapDriftCompensationKey: true,
        ] as [String: Any]
      ],
    ]
    try check(
      AudioHardwareCreateAggregateDevice(settings as CFDictionary, &device),
      "Create private aggregate")

    let format = try read(
      device, kAudioDevicePropertyStreamFormat, AudioStreamBasicDescription(),
      scope: kAudioDevicePropertyScopeInput)
    guard format.mFormatID == kAudioFormatLinearPCM,
      format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
      format.mBitsPerChannel == 32, format.mChannelsPerFrame == 2
    else { throw Failure("Expected stereo Float32 input, got \(format)") }
    guard format.mSampleRate == mix.rate else {
      throw Failure("The output changed from \(mix.rate) to \(format.mSampleRate) Hz.")
    }

    try check(
      AudioDeviceCreateIOProcIDWithBlock(&io, device, mix.queue) {
        [unowned self] _, input, time, _, _ in add(input, time: time.pointee)
      }, "Register callback")
    try check(AudioDeviceStart(device, io), "Start tap. Check System Audio Recording access")
  }

  private func add(_ input: UnsafePointer<AudioBufferList>, time: AudioTimeStamp) {
    let buffer = input.pointee.mBuffers
    guard input.pointee.mNumberBuffers == 1, buffer.mNumberChannels == 2, let data = buffer.mData
    else {
      mix.problem = "Core Audio changed the stream layout. Later sound is missing."
      return
    }
    let source = data.assumingMemoryBound(to: Float.self)
    let count = Int(buffer.mDataByteSize) / 8
    if let nextSample, time.mSampleTime >= nextSample - 0.5 {
      let gap = Int(min(Double(mix.capacity), (time.mSampleTime - nextSample).rounded()))
      mix.droppedFrames += gap
      frame += gap
    } else {
      // The first buffer, or the clock restarted with a new audio route.
      frame = mix.frame(at: time.mHostTime)
      if joinedLate, nextSample == nil,
        (0..<count * 2).contains(where: { abs(source[$0]) > 1e-4 })
      {
        mix.problem =
          "An app played before Argent could attach, so the start of its first sound is missing. "
          + "Reduce host load, or play a sound once before the recording."
      }
    }
    nextSample = time.mSampleTime + Double(count)
    for i in 0..<max(0, min(count, mix.capacity - frame)) * 2 {
      mix.samples[frame * 2 + i] += source[i]
    }
    frame += count
  }

  func close() {
    if let io {
      AudioDeviceStop(device, io)
      AudioDeviceDestroyIOProcID(device, io)
      mix.queue.sync {}
    }
    if device != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(device) }
    if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
  }
}

/// Plays the mix on the Mac, because a tapped process is muted there.
final class Monitor {
  /// What a new simulator applies.
  private let defaultVolume: Float = 0.36
  private let mix: Mix
  private let device: AudioObjectID
  private var io: AudioDeviceIOProcID?
  private let delay: Int
  private var next = 0

  init(_ mix: Mix, on device: AudioObjectID) throws {
    self.mix = mix
    self.device = device
    delay = Int(mix.rate * 0.06)
    let format = try read(
      device, kAudioDevicePropertyStreamFormat, AudioStreamBasicDescription(),
      scope: kAudioDevicePropertyScopeOutput)
    guard format.mFormatFlags & kAudioFormatFlagIsFloat != 0, format.mBitsPerChannel == 32 else {
      throw Failure("Expected Float32 output, got \(format)")
    }
    try check(
      AudioDeviceCreateIOProcIDWithBlock(&io, device, mix.queue) {
        [unowned self] _, _, _, output, time in
        play(UnsafeMutableAudioBufferListPointer(output), at: time.pointee.mHostTime)
      }, "Register playback")
    try check(AudioDeviceStart(device, io), "Start playback")
  }

  private func play(_ buffers: UnsafeMutableAudioBufferListPointer, at hostTime: UInt64) {
    // Rounding the host time of every buffer would click, so only resync after a jump.
    let due = mix.frame(at: hostTime) - delay
    if abs(next - due) > delay / 2 { next = due }
    var channel = 0
    var count = 0
    for buffer in buffers {
      guard let data = buffer.mData?.assumingMemoryBound(to: Float.self) else { continue }
      let channels = Int(buffer.mNumberChannels)
      count = Int(buffer.mDataByteSize) / 4 / channels
      for i in 0..<count * channels {
        let (at, side) = (next + i / channels, channel + i % channels)
        let audible = side < 2 && (0..<mix.capacity).contains(at)
        data[i] = audible ? mix.samples[at * 2 + side] * defaultVolume : 0
      }
      channel += channels
    }
    next += count
  }

  func close() {
    guard let io else { return }
    AudioDeviceStop(device, io)
    AudioDeviceDestroyIOProcID(device, io)
    mix.queue.sync {}
  }
}

/// macOS delivers zeros instead of an error when it denies access, so record a sound of our own,
/// too quiet to hear.
func hearsItself(through output: AudioObjectID, rate: Double) throws -> Bool {
  let (played, heard) = (Mix(rate: rate, seconds: 1), Mix(rate: rate, seconds: 1))
  played.samples.update(repeating: 1e-4, count: played.capacity * 2)
  let monitor = try Monitor(played, on: output)
  defer { monitor.close() }
  guard let process = audioProcesses(where: { $1 == getpid() }).first else { return false }
  let source = try Source(process: process, mix: heard, joinedLate: false)
  defer { source.close() }
  for _ in 0..<100 {
    usleep(10_000)
    if heard.queue.sync(execute: { (0..<heard.capacity * 2).contains { heard.samples[$0] != 0 } }) {
      return true
    }
  }
  return false
}

func message(_ line: String) {
  FileHandle.standardError.write(Data((line + "\n").utf8))
}

/// Arguments: launchd_sim PID, UDID, bundle ID or "-" for every app, limit in seconds.
/// stdout is stereo PCM16, stderr has READY, WARN, and ERROR lines, and the end of stdin stops.
func run() throws {
  let args = CommandLine.arguments
  guard args.count == 5, let simulator = Int32(args[1]), simulator > 1,
    let seconds = Double(args[4]), (1...60).contains(seconds)
  else { throw Failure("Expected simulator PID, UDID, bundle ID, and time limit.") }
  let target = Target(
    simulator: simulator, udid: args[2], bundleID: args[3] == "-" ? nil : args[3])

  let wake = DispatchSemaphore(value: 0)
  let lock = NSLock()
  var stopped = false
  func stop() {
    lock.withLock { stopped = true }
    wake.signal()
  }
  Thread.detachNewThread {
    while let data = try? FileHandle.standardInput.read(upToCount: 1), !data.isEmpty {}
    stop()
  }
  let lifetime = DispatchSource.makeProcessSource(
    identifier: simulator, eventMask: .exit, queue: .global())
  lifetime.setEventHandler(handler: stop)
  lifetime.resume()
  defer { lifetime.cancel() }

  var list = address(kAudioHardwarePropertyProcessObjectList)
  let changes: AudioObjectPropertyListenerBlock = { _, _ in wake.signal() }
  AudioObjectAddPropertyListenerBlock(system, &list, .global(qos: .userInteractive), changes)
  defer {
    AudioObjectRemovePropertyListenerBlock(system, &list, .global(qos: .userInteractive), changes)
  }

  let output = try read(system, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0))
  guard output != kAudioObjectUnknown else {
    throw Failure("This Mac has no audio output device. Connect one, or install a virtual one.")
  }
  let rate = try read(output, kAudioDevicePropertyNominalSampleRate, 0.0)
  // The user may be answering the prompt.
  let deadline = Date() + 15
  while try !hearsItself(through: output, rate: rate) {
    guard Date() < deadline, !lock.withLock({ stopped }) else {
      throw Failure(
        "macOS does not let Argent record audio. In System Settings > Privacy & Security > Screen & "
          + "System Audio Recording, turn on the app that runs Argent, or add it with +. Then retry.")
    }
  }

  let mix = Mix(rate: rate, seconds: seconds)
  var sources: [AudioObjectID: Source] = [:]
  func refresh(joinedLate: Bool) throws {
    let current = target.processes()
    for (process, source) in sources where !current.contains(process) {
      source.close()
      sources[process] = nil
    }
    for process in current where sources[process] == nil {
      do {
        sources[process] = try Source(process: process, mix: mix, joinedLate: joinedLate)
      } catch {
        // Ignore a process that has just exited.
        if target.processes().contains(process) { throw error }
      }
    }
  }
  try refresh(joinedLate: false)
  let monitor = try Monitor(mix, on: output)
  message("READY \(Int(mix.rate)) \(Int(mix.startedAt.timeIntervalSince1970 * 1000))")

  var problem: String?
  while mix.frame(at: AudioGetCurrentHostTime()) < mix.capacity {
    _ = wake.wait(timeout: .now() + 0.1)
    if lock.withLock({ stopped }) { break }
    guard (try? read(system, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0))) == output,
      (try? read(output, kAudioDevicePropertyNominalSampleRate, 0.0)) == rate
    else {
      problem = "The Mac switched its audio output, so the recording ends there. Repeat it."
      break
    }
    do { try refresh(joinedLate: true) } catch { problem = "\(error)" }
  }
  let frames = min(mix.capacity, mix.frame(at: AudioGetCurrentHostTime()))
  // Let the last buffers arrive.
  Thread.sleep(forTimeInterval: 0.05)
  sources.values.forEach { $0.close() }
  monitor.close()

  var warnings = [problem, mix.problem].compactMap { $0 }
  if mix.droppedFrames > 0 {
    let ms = Int((Double(mix.droppedFrames) / mix.rate * 1000).rounded(.up))
    warnings.append("macOS dropped \(ms) ms of sound. Reduce host load and repeat.")
  }
  if kill(simulator, 0) != 0 { warnings.append("The simulator shut down.") }
  if !warnings.isEmpty { message("WARN " + warnings.joined(separator: " ")) }

  var pcm = Data(count: frames * 4)
  pcm.withUnsafeMutableBytes { bytes in
    let samples = bytes.bindMemory(to: Int16.self)
    for i in samples.indices {
      let x = mix.samples[i].isFinite ? mix.samples[i] : 0
      samples[i] = Int16(clamping: Int((max(-1, min(1, x)) * 32768).rounded())).littleEndian
    }
  }
  try FileHandle.standardOutput.write(contentsOf: pcm)
}

do { try run() } catch {
  message("ERROR \(error)")
  exit(1)
}
