import { fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AvatarUpload } from './avatar-upload'

describe('AvatarUpload file selection', () => {
  beforeEach(() => {
    vi.stubGlobal('alert', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const select = (file: File) => {
    const onUpload = vi.fn().mockResolvedValue(undefined)
    const { container } = render(<AvatarUpload fallbackText="Ada Lovelace" onUpload={onUpload} />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })
    return { input, onUpload }
  }

  it('offers only the image types the API accepts', () => {
    const { input } = select(new File(['x'], 'a.png', { type: 'image/png' }))
    expect(input.accept).toBe('image/png,image/jpeg,image/gif,image/webp,image/avif')
  })

  it('uploads a PNG', async () => {
    const file = new File(['x'], 'a.png', { type: 'image/png' })
    const { onUpload } = select(file)
    await waitFor(() => expect(onUpload).toHaveBeenCalledWith(file))
    expect(globalThis.alert).not.toHaveBeenCalled()
  })

  it.each([
    ['a.svg', 'image/svg+xml'],
    ['a.html', 'text/html'],
    ['a.bmp', 'image/bmp'],
  ])('does not upload %s', (name, type) => {
    const { onUpload } = select(new File(['x'], name, { type }))
    expect(onUpload).not.toHaveBeenCalled()
    expect(globalThis.alert).toHaveBeenCalledWith(
      'Please select a PNG, JPEG, GIF, WebP or AVIF image',
    )
  })
})
