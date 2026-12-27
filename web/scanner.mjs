async function nativeReader() {
  if (!globalThis.BarcodeDetector) return null
  try {
    const formats = await BarcodeDetector.getSupportedFormats?.()
    if (formats && !formats.includes('qr_code')) return null
    const detector = new BarcodeDetector({ formats: ['qr_code'] })
    return async video => (await detector.detect(video))[0]?.rawValue
  } catch {
    return null
  }
}

async function localReader(photo = false) {
  // The vendored UMD build defines self.jsQR. Frames never leave this page.
  await import('./vendor/jsQR.js')
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context || typeof globalThis.jsQR !== 'function') throw new Error('QR unavailable')
  return source => {
    // The viewfinder is square. Keep the entire photo so off-centre codes survive.
    const w = photo ? source.width : source.videoWidth
    const h = photo ? source.height : source.videoHeight
    const sw = photo ? w : Math.min(w, h)
    const sh = photo ? h : sw
    const scale = Math.min(1, (photo ? 1920 : 960) / Math.max(sw, sh))
    const width = Math.max(1, Math.round(sw * scale))
    const height = Math.max(1, Math.round(sh * scale))
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    context.drawImage(source, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, width, height)
    const frame = context.getImageData(0, 0, width, height)
    return globalThis.jsQR(frame.data, width, height, { inversionAttempts: 'dontInvert' })?.data
  }
}

const alternative = '也可点「从相册选择二维码」，选取电脑上的配对码图片。'

export function createScanner(ui, onCode) {
  let current

  function stop() {
    if (!current) return
    const session = current
    current = null
    clearTimeout(session.timer)
    window.removeEventListener('pagehide', stop)
    document.removeEventListener('visibilitychange', onVisibility)
    ui.hideScanner()
    for (const track of session.stream?.getTracks() || []) {
      if (track.readyState !== 'ended') track.stop()
    }
  }

  function onVisibility() {
    if (document.hidden) stop()
  }

  async function submit(value) {
    stop()
    try {
      await onCode(value)
    } catch {
      ui.scanProblem('无法使用此二维码，请重新扫描电脑上的配对码。')
    }
  }

  async function scanImage(file) {
    stop()
    const session = current = {}
    let bitmap, value
    try {
      bitmap = await createImageBitmap(file)
      const read = await localReader(true)
      if (session !== current) return
      value = read(bitmap)
    } catch {
      if (session !== current) return
      stop()
      ui.scanProblem('无法读取图片，请选择清晰的 PNG 或 JPEG 图片，或直接扫描电脑上的二维码。')
      return
    } finally {
      bitmap?.close()
    }
    if (!value) {
      stop()
      ui.scanProblem('图片中未识别到二维码，请选取包含完整配对码的清晰图片。')
      return
    }
    await submit(value)
  }

  async function start() {
    stop()
    if (!navigator.mediaDevices?.getUserMedia) {
      ui.scanProblem('此浏览器无法打开相机。' + alternative)
      return
    }
    const session = current = {}
    window.addEventListener('pagehide', stop)
    document.addEventListener('visibilitychange', onVisibility)

    function fail(message) {
      if (session !== current) return
      stop()
      ui.scanProblem(message + alternative)
    }

    let video, read, usingNative
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: { ideal: 'environment' } },
      })
      // A cancelled permission prompt may still resolve after a later scan starts.
      if (session !== current) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      session.stream = stream
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => fail('相机连接已中断。'), { once: true })
      }
      video = ui.showScanner(stream)
      await video.play()
    } catch (error) {
      fail(error.name === 'NotAllowedError' ? '相机权限未开启。允许相机访问后可重试。' : '相机无法打开。')
      return
    }

    async function scanFrame() {
      if (session !== current) return
      if (video.srcObject !== session.stream) return stop()
      let value
      try {
        if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
          value = await read(video)
        }
      } catch {
        if (!usingNative) return fail('当前浏览器无法识别二维码。')
        if (session !== current) return
        usingNative = false
        try {
          read = await localReader()
        } catch {
          return fail('扫码组件加载失败。')
        }
      }
      if (session !== current) return
      if (value) await submit(value)
      else session.timer = setTimeout(scanFrame, 160)
    }

    try {
      read = await nativeReader()
      usingNative = Boolean(read)
      if (!read && current === session) read = await localReader()
    } catch {
      return fail('扫码组件加载失败。')
    }
    await scanFrame()
  }

  return { start, stop, scanImage }
}
