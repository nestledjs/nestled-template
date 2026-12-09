export declare const REDACTED: string
export declare function redactUrl(url: string | undefined): string
export declare function accessLog<T>(
  morgan: {
    token: (
      name: string,
      callback: (req: { originalUrl?: string; url?: string }) => string,
    ) => unknown
  } & ((format: string, options?: object) => T),
  format: string,
  options?: object,
): T
