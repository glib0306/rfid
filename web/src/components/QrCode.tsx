import React, { useMemo } from 'react';
import qrcode from 'qrcode-generator';

/**
 * A QR code drawn as SVG in the browser. The text (for two-factor setup, an otpauth:// URL that
 * contains the secret) never leaves the page: nothing is fetched from any server.
 */
export function QrCode({ text, size = 200, label }: { text: string; size?: number; label: string }) {
  const path = useMemo(() => {
    const qr = qrcode(0, 'M'); // 0 = smallest version that fits; M = about 15% error correction
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
    }
    return { d, view: n + 8 }; // 4-module quiet zone on every side, as the QR standard requires
  }, [text]);
  return (
    <svg role="img" aria-label={label} width={size} height={size} viewBox={`0 0 ${path.view} ${path.view}`}
      shapeRendering="crispEdges" style={{ display: 'block', background: '#fff' }}>
      <path d={path.d} fill="#000" />
    </svg>
  );
}
