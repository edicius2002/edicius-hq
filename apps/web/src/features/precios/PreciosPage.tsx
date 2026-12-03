import { useEffect, useRef, useState } from 'react';

import { PageLoader } from '@/shared/ui/PageLoader';

export function PreciosPage() {
  const frame = useRef<HTMLIFrameElement>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!loading) return;
    let child: Window | null = null;
    let paint = 0;
    // The iframe navigates from about:blank. Its load event can wait on images long
    // after the new document has a catalog shell (or an error) ready to paint.
    const timer = window.setInterval(() => {
      const doc = frame.current?.contentDocument;
      if (!doc?.defaultView || doc.URL === 'about:blank' || !doc.body?.firstElementChild) return;
      child = doc.defaultView;
      window.clearInterval(timer);
      paint = child.requestAnimationFrame(() => setLoading(false));
    }, 50);
    return () => {
      window.clearInterval(timer);
      child?.cancelAnimationFrame(paint);
    };
  }, [loading]);

  return (
    <>
      {loading && <PageLoader label="Loading Precios PE" />}
      <iframe
        ref={frame}
        style={{ visibility: loading ? 'hidden' : undefined }}
        src="/api/precios?path=/"
        title="Precios PE"
        sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        onLoad={(event) => {
          // Browser-generated error documents can be opaque to the parent.
          if (event.currentTarget.contentDocument?.URL !== 'about:blank') setLoading(false);
        }}
      />
    </>
  );
}
