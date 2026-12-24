// Finds people and animals in raw video frames with the detectors built into macOS, on this Mac only.
// Optionally adds a Core ML object model for vehicles. Reads BGRA frames on stdin, writes one JSON line per frame.
// It reports boxes only: no faces, no features that could recognise someone, nothing is stored.
import CoreML
import Foundation
import Vision

func fail(_ message: String) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(2)
}

var options: [String: String] = [:]
var it = CommandLine.arguments.dropFirst().makeIterator()
while let key = it.next() { options[key] = it.next() ?? "" }
let width = Int(options["--width"] ?? "") ?? 960
let height = Int(options["--height"] ?? "") ?? 540
let minimum = Float(options["--min"] ?? "") ?? 0.1
guard (64...4096).contains(width), (64...4096).contains(height) else { fail("bad frame size") }

let people = VNDetectHumanRectanglesRequest()
people.upperBodyOnly = false
let animals = VNRecognizeAnimalsRequest()
var requests: [VNRequest] = [people, animals]

let vehicleNames: Set<String> = ["car", "truck", "bus", "motorbike", "motorcycle", "bicycle", "train"]
var objects: VNCoreMLRequest?
if let path = options["--model"], !path.isEmpty {
  do {
    var url = URL(fileURLWithPath: path)
    if url.pathExtension != "mlmodelc" { url = try MLModel.compileModel(at: url) }
    let config = MLModelConfiguration()
    config.computeUnits = .all
    let r = VNCoreMLRequest(model: try VNCoreMLModel(for: try MLModel(contentsOf: url, configuration: config)))
    r.imageCropAndScaleOption = .scaleFit
    objects = r
    requests.append(r)
  } catch { fail("model could not be loaded: \(error.localizedDescription)") }
}

func name(_ d: MLComputeDevice) -> String {
  switch d {
  case .cpu: return "cpu"
  case .gpu: return "gpu"
  case .neuralEngine: return "neural-engine"
  @unknown default: return "other"
  }
}
func peakMb() -> Int {
  var u = rusage()
  getrusage(RUSAGE_SELF, &u)
  return Int(u.ru_maxrss / 1_048_576)
}
func emit(_ o: [String: Any]) {
  FileHandle.standardOutput.write(try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]))
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

var buffer: CVPixelBuffer?
CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &buffer)
guard let pixels = buffer else { fail("no memory for a frame") }

// Supported is not the same as used: time the person detector on each kind of processor.
if options["--probe"] != nil {
  var ms: [String: Double] = [:]
  let devices = (try? people.supportedComputeStageDevices[.main]) ?? []
  for d in devices {
    let r = VNDetectHumanRectanglesRequest()
    r.upperBodyOnly = false
    r.setComputeDevice(d, for: .main)
    var t: [Double] = []
    for _ in 0..<25 {
      let s = CFAbsoluteTimeGetCurrent()
      try? VNImageRequestHandler(cvPixelBuffer: pixels, options: [:]).perform([r])
      t.append((CFAbsoluteTimeGetCurrent() - s) * 1000)
    }
    ms[name(d)] = (t.sorted()[12] * 10).rounded() / 10
  }
  emit(["msPerFrame": ms, "peakMb": peakMb()])
  exit(0)
}

let frameBytes = width * height * 4
var frame = [UInt8](repeating: 0, count: frameBytes)
func readFrame() -> Bool {
  var got = 0
  while got < frameBytes {
    let n = frame.withUnsafeMutableBytes { read(0, $0.baseAddress! + got, frameBytes - got) }
    if n <= 0 { return false }
    got += n
  }
  return true
}

/// Brightness, and how much fine detail there is (variance of a Laplacian on every fourth pixel).
func quality() -> (luma: Double, sharp: Double) {
  var sum = 0.0, lap = 0.0, lap2 = 0.0, n = 0.0
  func y(_ i: Int) -> Double { 0.114 * Double(frame[i]) + 0.587 * Double(frame[i + 1]) + 0.299 * Double(frame[i + 2]) }
  let row = width * 4
  for r in stride(from: 4, to: height - 4, by: 4) {
    for c in stride(from: 4, to: width - 4, by: 4) {
      let i = r * row + c * 4
      let v = y(i)
      let l = 4 * v - y(i - 4) - y(i + 4) - y(i - row) - y(i + row)
      sum += v; lap += l; lap2 += l * l; n += 1
    }
  }
  return (sum / n, lap2 / n - (lap / n) * (lap / n))
}

/// Average brightness of 48 by 27 parts of the picture, so that movement can be found without storing frames.
func grid() -> [Int] {
  var sum = [Double](repeating: 0, count: 48 * 27), n = sum
  for r in stride(from: 0, to: height, by: 4) {
    for c in stride(from: 0, to: width, by: 4) {
      let i = (r * width + c) * 4, cell = (r * 27 / height) * 48 + c * 48 / width
      sum[cell] += 0.114 * Double(frame[i]) + 0.587 * Double(frame[i + 1]) + 0.299 * Double(frame[i + 2])
      n[cell] += 1
    }
  }
  return zip(sum, n).map { Int(($0 / max(1, $1)).rounded()) }
}

func box(_ kind: String, _ confidence: Float, _ b: CGRect) -> [Any] {
  func r(_ x: CGFloat) -> Double { (Double(min(1, max(0, x))) * 10000).rounded() / 10000 }
  // Vision counts from the bottom left; everything else here counts from the top left.
  return [kind, (Double(confidence) * 1000).rounded() / 1000, r(b.minX), r(1 - b.maxY), r(b.width), r(b.height)]
}

var index = 0
let started = CFAbsoluteTimeGetCurrent()
var busy = 0.0
while readFrame() {
  autoreleasepool {
    CVPixelBufferLockBaseAddress(pixels, [])
    let base = CVPixelBufferGetBaseAddress(pixels)!
    let stride = CVPixelBufferGetBytesPerRow(pixels)
    frame.withUnsafeBytes { src in
      for r in 0..<height { memcpy(base + r * stride, src.baseAddress! + r * width * 4, width * 4) }
    }
    CVPixelBufferUnlockBaseAddress(pixels, [])
    var found: [[Any]] = []
    let s = CFAbsoluteTimeGetCurrent()
    do { try VNImageRequestHandler(cvPixelBuffer: pixels, options: [:]).perform(requests) } catch { fail("detection failed: \(error.localizedDescription)") }
    busy += CFAbsoluteTimeGetCurrent() - s
    for o in people.results ?? [] where o.confidence >= minimum { found.append(box("person", o.confidence, o.boundingBox)) }
    for o in animals.results ?? [] where o.confidence >= minimum { found.append(box("animal", o.confidence, o.boundingBox)) }
    for case let o as VNRecognizedObjectObservation in objects?.results ?? [] where o.confidence >= minimum {
      if let l = o.labels.first, vehicleNames.contains(l.identifier.lowercased()) { found.append(box("vehicle", o.confidence, o.boundingBox)) }
    }
    let q = quality()
    var line: [String: Any] = ["i": index, "luma": (q.luma * 10).rounded() / 10, "sharp": (q.sharp * 10).rounded() / 10, "d": found]
    if options["--grid"] != nil { line["g"] = grid() }
    emit(line)
  }
  index += 1
}
emit(["done": index, "seconds": ((CFAbsoluteTimeGetCurrent() - started) * 100).rounded() / 100, "detectMs": index > 0 ? (busy / Double(index) * 10000).rounded() / 10 : 0, "peakMb": peakMb()])
