"use client";

import { MAX_TEXT, MAX_WHY } from "@/lib/types";
import s from "./listener.module.css";

interface Props {
  text: string;
  why: string;
  onText: (v: string) => void;
  onWhy: (v: string) => void;
  onRecord: () => void;
}

const COUNT_FROM = 200; // show the counter only when the limit is near

export default function WriteBox({ text, why, onText, onWhy, onRecord }: Props) {
  return (
    <div className={s.write}>
      <div className={s.nudge}>
        <p>
          <b>We&apos;d love to hear your voice.</b> We prefer questions in audio so we can play them on the show. Prefer typing? That
          works too.
        </p>
        <button type="button" className="btn btn-ghost" onClick={onRecord}>Record it instead</button>
      </div>
      <div className={s.field}>
        <label className={s.label} htmlFor="tx">
          What&apos;s your question or thought? <span className="hint">(required)</span>
        </label>
        <textarea id="tx" rows={5} required aria-required="true" value={text} maxLength={MAX_TEXT} onChange={(e) => onText(e.target.value)} />
        {MAX_TEXT - text.length <= COUNT_FROM && <p className={s.note}>{MAX_TEXT - text.length} characters left</p>}
      </div>
      <div className={s.field}>
        <label className={s.label} htmlFor="wy">
          Why does this matter to you? <span className="hint">(optional)</span>
        </label>
        <textarea id="wy" rows={2} placeholder="Helps us understand where you're coming from!" value={why} maxLength={MAX_WHY} onChange={(e) => onWhy(e.target.value)} />
        {MAX_WHY - why.length <= COUNT_FROM && <p className={s.note}>{MAX_WHY - why.length} characters left</p>}
      </div>
    </div>
  );
}
