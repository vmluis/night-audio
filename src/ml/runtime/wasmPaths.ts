/**
 * Browser wasm paths for ONNX Runtime.
 *
 * The 14.8 MB binary is served from the versioned public path so the app's
 * "prepare offline" step can download it with progress and the service worker
 * can serve it cache-first. The ~24 KB loader module is emitted by Vite as an
 * app asset (importing it from /public is rejected by the dev server).
 */
import glueUrl from "./ort-glue.mjs?url";
import { ORT_WASM_PATH } from "../models/yamnet";

export const browserWasmPaths = {
  wasm: `${ORT_WASM_PATH}ort-wasm-simd-threaded.wasm`,
  mjs: glueUrl,
};
