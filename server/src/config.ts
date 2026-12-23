function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing environment variable ${name}`);
  return v;
}

export const config = {
  db: {
    host: req('DB_HOST', '127.0.0.1'),
    port: Number(req('DB_PORT', '3306')),
    user: req('DB_USER', 'root'),
    password: process.env.DB_PASSWORD ?? '',
    database: req('DB_NAME', 'smartcampus_rfid'),
  },
  port: Number(req('API_PORT', '4100')),
  jwtSecret: req('JWT_SECRET', 'dev-only-change-me'),
  jwtTtlSeconds: 8 * 3600,
  devDeviceSecret: req('DEV_DEVICE_SECRET', 'dev-device-secret'),
  /** Device request timestamps must be within this window (replay protection). */
  deviceClockSkewMs: 60_000,
  /** A grant and a passage on the same lane and direction match if this close in time. */
  passageMatchWindowMs: 10_000,
  /** A device is marked offline after this long without contact. */
  deviceOfflineAfterMs: 30_000,
};
