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

async function localReader() {
  // The vendored UMD build defines self.jsQR. Frames never leave this page.
  await import('/vendor/jsQR.js')
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context || typeof globalThis.jsQR !== 'function') throw new Error('QR unavailable')
  return video => {
    const { videoWidth: w, videoHeight: h } = video
    const crop = Math.min(w, h)
    const size = Math.min(crop, 960)
    if (canvas.width !== size || canvas.height !== size) canvas.width = canvas.height = size
    context.drawImage(video, (w - crop) / 2, (h - crop) / 2, crop, crop, 0, 0, size, size)
    const frame = context.getImageData(0, 0, size, size)
    return globalThis.jsQR(frame.data, size, size, { inversionAttempts: 'dontInvert' })?.data
  }
}

const alternative = '请用手机系统相机扫码，或输入配对链接。'

export function createScanner(ui, onLink) {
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

  async function start() {
    if (current) return
    if (!navigator.mediaDevices?.getUserMedia) {
      ui.toast('此浏览器无法打开相机。' + alternative)
      return
    }
    const session = current = {}
    window.addEventListener('pagehide', stop)
    document.addEventListener('visibilitychange', onVisibility)

    function fail(message) {
      if (session !== current) return
      stop()
      ui.toast(message + alternative)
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
      if (value) {
        stop()
        try {
          await onLink(value)
        } catch {
          ui.toast('无法使用此二维码，请重新扫描电脑上的配对码。')
        }
      } else {
        session.timer = setTimeout(scanFrame, 160)
      }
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

  return { start, stop }
}
