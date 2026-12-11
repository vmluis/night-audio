# NOTICE — `yamnet-class-map.csv`

This file is a **trimmed, annotated derivative** of Google's YAMNet class map.

| | |
|---|---|
| Upstream file | `yamnet_class_map.csv` (521 rows) |
| Upstream URL | https://raw.githubusercontent.com/tensorflow/models/master/research/audioset/yamnet/yamnet_class_map.csv |
| Fetched | 2026-12-11, 14,096 bytes, sha256 `cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2` |
| What we changed | kept 92 of 521 rows; added `category`, `weight`, `notes` columns |
| Upstream code licence | Apache-2.0 (tensorflow/models `research/audioset/yamnet`) |
| **Class names licence** | **CC BY-SA 4.0** — the `display_name` strings are AudioSet ontology labels |

### Primary source for that licence

Google's own AudioSet page (https://research.google.com/audioset/download.html) states:

> "The dataset is made available by Google Inc. under a Creative Commons Attribution 4.0
> International (**CC BY 4.0**) license, while **the ontology is available under a
> Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0) license**."

The ontology is the class vocabulary — exactly what `yamnet_class_map.csv` reproduces. So
the **ontology: CC BY-SA 4.0** / **dataset audio: CC BY 4.0** split is Google's own, and
independently the HF mirror ships the same licence as `LICENSE-class-map`.

## Obligations because of CC BY-SA 4.0

1. **Attribution** — credit Google / the AudioSet ontology, link to the licence.
2. **ShareAlike** — this derivative (including our added `category`/`weight`/`notes`
   columns) must itself be distributed under **CC BY-SA 4.0**. Do not relicense it as
   MIT/Apache/proprietary on its own.
3. **No additional restrictions** — do not DRM or contractually restrict this file.

**Commercial use is allowed.** CC BY-SA 4.0 is not a non-commercial licence.

**Scope of the copyleft:** ShareAlike reaches derivative works *of this data file*.
Shipping this CSV as a separate, unmodified-partition data asset alongside the app's
own proprietary code is aggregation, and does not by itself relicense the application.
Keep the file separable and clearly licensed (this NOTICE shipped next to it) and the
obligation is satisfied. If the mapping is later folded into proprietary code, get a
lawyer's read.

> Correction to the brief: the class map is **CC BY-SA 4.0**, not CC-BY-4.0. The
> `-SA` (ShareAlike) is the actionable difference. The YAMNet **weights** remain
> Apache-2.0, which is the licence that actually matters for the model asset.

## Suggested in-app attribution

> Sound event labels from the AudioSet ontology (Google), CC BY-SA 4.0.
> YAMNet model © Google, Apache-2.0.
