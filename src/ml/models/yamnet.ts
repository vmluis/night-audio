// The wasm-only entry: the default bundle pulls in the WebGPU (jsep) binary,
// which is 30 MB we do not need and cannot cache comfortably.
import * as ort from "onnxruntime-web/wasm";

export const YAMNET_SAMPLE_RATE = 16000;
export const YAMNET_WINDOW = 15360; // 0.96 s
export const YAMNET_HOP = 7680; // 0.48 s
export const YAMNET_CLASSES = 521;

const BASE = import.meta.env.BASE_URL;
export const MODEL_URL = `${BASE}models/yamnet/v1/yamnet.onnx`;
export const ORT_WASM_PATH = `${BASE}wasm/ort/1.31.1/`;

let configured = false;
type WasmPaths = string | { wasm?: string; mjs?: string };
let wasmPathOverride: WasmPaths | null = null;

/** Node/benchmark escape hatch: point the runtime at a local dist directory. */
export function setWasmPathOverride(path: WasmPaths): void {
  wasmPathOverride = path;
  configured = false;
}

function configureRuntime(): void {
  if (configured) return;
  // No CDN, ever: the wasm lives next to the app and is served by the service
  // worker from the model cache.
  ort.env.wasm.wasmPaths = wasmPathOverride ?? ORT_WASM_PATH;
  // Threads need SharedArrayBuffer + COOP/COEP. One thread is enough for the
  // ~2% of audio that reaches the model, and it keeps install simple on iOS.
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.logLevel = "error";
  configured = true;
}

export interface YamnetOutput {
  /** [frames, 521] flattened. */
  scores: Float32Array;
  frames: number;
}

export class YamnetModel {
  private constructor(
    private readonly session: ort.InferenceSession,
    private readonly inputName: string,
    private readonly scoreName: string,
  ) {}

  static async load(model: string | ArrayBuffer = MODEL_URL): Promise<YamnetModel> {
    configureRuntime();
    let buffer: ArrayBuffer;
    if (typeof model === "string") {
      const response = await fetch(model);
      if (!response.ok) {
        throw new Error(`Could not load the audio model (HTTP ${response.status}).`);
      }
      buffer = await response.arrayBuffer();
    } else {
      buffer = model;
    }
    const session = await ort.InferenceSession.create(buffer, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    });
    const inputName = session.inputNames[0];
    if (!inputName) throw new Error("The audio model has no inputs.");
    const scoreName =
      session.outputNames.find((name) => name === "output_0") ??
      session.outputNames[0];
    if (!scoreName) throw new Error("The audio model has no outputs.");
    return new YamnetModel(session, inputName, scoreName);
  }

  get outputNames(): readonly string[] {
    return this.session.outputNames;
  }

  /**
   * Run one 0.96 s window. The model frames internally, so feeding a longer
   * waveform returns one score row per 0.48 s hop.
   */
  async run(waveform: Float32Array): Promise<YamnetOutput> {
    const tensor = new ort.Tensor("float32", waveform, [waveform.length]);
    const results = await this.session.run({ [this.inputName]: tensor }, [this.scoreName]);
    const output = results[this.scoreName];
    if (!output) throw new Error("The audio model returned no scores.");
    const frames = output.dims.length >= 2 ? Number(output.dims[0]) : 1;
    return { scores: output.data as Float32Array, frames };
  }

  async dispose(): Promise<void> {
    try {
      await this.session.release();
    } catch {
      /* best effort */
    }
  }
}
