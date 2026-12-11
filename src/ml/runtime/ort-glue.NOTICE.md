# Vendored file: `ort-glue.mjs`

Unmodified copy of `node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs`
from `onnxruntime-web@1.31.1`.

- Copyright (c) Microsoft Corporation.
- MIT License — https://github.com/microsoft/onnxruntime/blob/main/LICENSE
- Why vendored: ONNX Runtime loads this Emscripten glue module dynamically from
  `ort.env.wasm.wasmPaths`; keeping it under `src/` lets Vite emit it as a
  versioned app asset so the app can run fully offline.
