export interface UploadResult {
  id: string
  provider: string
  providerFileId: string
  /** The file's permanent URL. Left out when the provider has none (a private bucket). */
  url?: string
  publicUrl?: string
  filename: string
  mimeType: string
  size: number
  folder?: string
  width?: number
  height?: number
  metadata?: Record<string, any>
}
