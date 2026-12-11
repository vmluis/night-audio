# Model and runtime notices

## YAMNet

- Model: YAMNet (AudioSet sound event classifier), Google LLC.
- Weights licence: Apache License 2.0 — https://www.apache.org/licenses/LICENSE-2.0
- Source of this ONNX export: https://huggingface.co/rostrumstudios/yamnet
  (tf2onnx export of Google's `audioset/yamnet.h5`; weights verified 1:1).
- Input: mono 16 kHz float32 waveform. Outputs: 521 AudioSet class scores,
  1024-d embedding, log-mel spectrogram.

## AudioSet ontology labels

- The class names in `class-map.csv` / `class-map.json` come from the AudioSet
  ontology, licensed CC BY-SA 4.0 — https://creativecommons.org/licenses/by-sa/4.0/
- Attribution: "Sound event labels from the AudioSet ontology (Google), CC BY-SA 4.0."
- These files are separate data assets, shipped unmodified apart from selecting
  and annotating 92 of the 521 rows. The application code is not derived from them.

## ONNX Runtime Web

- Copyright (c) Microsoft Corporation. MIT License.
- https://github.com/microsoft/onnxruntime

## mpg123 (MP3 decoding)

- The MP3 decoder WebAssembly module bundled by `mpg123-decoder` is built from
  mpg123, licensed LGPL-2.1. It is loaded as a separate, unmodified module.
- https://www.mpg123.de/
