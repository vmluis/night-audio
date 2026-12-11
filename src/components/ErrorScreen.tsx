import type { CSSProperties } from "react";
import { CrescentMark, IconImport } from "./Icons";

interface ErrorScreenProps {
  message: string;
  fileName?: string;
  onTryAnotherFile: () => void;
  onHome: () => void;
}

interface Explanation {
  title: string;
  body: string;
  hint: string;
}

/**
 * Turn a decoder/worker message into plain language and a next step. The raw
 * message stays visible in small mono type for debugging.
 */
function explain(message: string): Explanation {
  const text = message.toLowerCase();

  if (/(audiodecoder|codec|m4a|aac|mp4a)/.test(text)) {
    return {
      title: "This iPhone can’t open M4A files yet.",
      body: "M4A decoding needs iOS 26 or newer. Open the recording in Voice Memos, share it as WAV or MP3, and select that file here.",
      hint: "WAV and MP3 work on this device today.",
    };
  }

  if (/(corrupt|damaged|invalid|truncated|unexpected end|header|malformed)/.test(text)) {
    return {
      title: "This file looks incomplete.",
      body: "The recording stopped before the end of the audio, so there was nothing reliable to scan. Open it once in Voice Memos to check it plays, then export it again.",
      hint: "A fresh export from Voice Memos usually fixes it.",
    };
  }

  if (/(memory|heap|allocation|out of)/.test(text)) {
    return {
      title: "The night was too big to hold.",
      body: "The file may be longer or larger than this iPhone can scan in one pass. Try a recording under nine hours, or export it as MP3 to make it smaller.",
      hint: "MP3 is the lightest format for long nights.",
    };
  }

  return {
    title: "The analysis stopped.",
    body: "Something interrupted the scan before it finished. Nothing was uploaded and the recording is untouched. Try the file again, or pick a different recording.",
    hint: "If it keeps stopping at the same second, the file is the likely cause.",
  };
}

export function ErrorScreen({
  message,
  fileName,
  onTryAnotherFile,
  onHome,
}: ErrorScreenProps) {
  const detail = explain(message);

  return (
    <section className="screen screen--error error" aria-labelledby="error-title">
      <div className="error__top rise" style={{ "--i": 0 } as CSSProperties}>
        <p className="eyebrow eyebrow--amber">Analysis stopped</p>
      </div>

      <div className="error__body">
        <div className="error__mark rise" style={{ "--i": 1 } as CSSProperties}>
          <CrescentMark size={34} />
        </div>

        <h1 id="error-title" className="error__title serif rise" style={{ "--i": 2 } as CSSProperties}>
          {detail.title}
        </h1>

        <p className="error__text rise" style={{ "--i": 3 } as CSSProperties}>
          {detail.body}
        </p>

        <p className="error__hint rise" style={{ "--i": 4 } as CSSProperties}>
          {detail.hint}
        </p>

        {fileName ? (
          <p className="error__file mono">{fileName}</p>
        ) : null}
        <p className="error__detail mono">{message}</p>
      </div>

      <div className="error__foot rise" style={{ "--i": 5 } as CSSProperties}>
        <button
          type="button"
          className="btn btn--amber btn--block"
          onClick={onTryAnotherFile}
        >
          <span className="btn__label">Try another file</span>
          <IconImport size={18} className="btn__icon" />
        </button>
        <button type="button" className="btn btn--quiet" onClick={onHome}>
          Back to home
        </button>
      </div>
    </section>
  );
}
