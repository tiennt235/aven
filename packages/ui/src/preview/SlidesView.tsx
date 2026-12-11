import { useEffect, useState } from "react";
import { LoadingState } from "../primitives/States.js";
import { useBlobUrl } from "./ImageView.js";
import { pptxOutline, type SlideImage, type SlideOutline } from "./pptx.js";

/**
 * A presentation as an outline: no JS renderer draws pptx faithfully, so
 * each slide is its number, title, text, pictures and speaker notes, under
 * an "Outline only" line (the viewer adds Open with the system app on the
 * desktop).
 */
export default function SlidesView({ data, name, onError }: { data: Uint8Array; name: string; onError: (message: string) => void }) {
  const [slides, setSlides] = useState<SlideOutline[] | null>(null);
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        setSlides(pptxOutline(data));
      } catch (e) {
        onError(`This presentation could not be read: ${e instanceof Error ? e.message : String(e)}`);
      }
    }, 16);
    return () => clearTimeout(t);
    // onError is the viewer's setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  if (!slides) return <LoadingState className="pad" label="Reading presentation…" />;
  return (
    <div className="slides-view" aria-label={`${name}, outline`}>
      {slides.length === 0 ? <p className="grid-note">This presentation has no slides.</p> : null}
      <ol className="slide-list">
        {slides.map((s) => (
          <li key={s.n} className="slide-item">
            <span className="slide-n mono" aria-hidden>
              {s.n}
            </span>
            <div className="slide-body">
              <h3 className="slide-title">{s.title || <span className="quiet">Slide {s.n} (no title)</span>}</h3>
              {s.text.length > 0 ? (
                <ul className="slide-text">
                  {s.text.map((t, i) => (
                    <li key={i}>{t}</li>
                  ))}
                </ul>
              ) : null}
              {s.images.length > 0 ? (
                <div className="slide-images">
                  {s.images.map((im) => (
                    <SlidePicture key={im.name} image={im} />
                  ))}
                </div>
              ) : null}
              {s.notes.length > 0 ? (
                <div className="slide-notes">
                  <span className="slide-notes-label">Notes</span>
                  {s.notes.map((t, i) => (
                    <p key={i}>{t}</p>
                  ))}
                </div>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

function SlidePicture({ image }: { image: SlideImage }) {
  const url = useBlobUrl(image.data, image.mime);
  return url ? <img className="checker" src={url} alt={image.name.slice(image.name.lastIndexOf("/") + 1)} /> : null;
}
