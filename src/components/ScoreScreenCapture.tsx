import { useEffect, useRef, useState } from 'react'

const MAX_FRAMES = 12

/** 닉네임과 점수 열이 바뀐 정도. 좌측 애니메이션, 상단 알림, 하단 본인 행은 비교에서 뺀다. */
function changed(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  let count = 0
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i + 1] - b[i + 1]) > 30) count++
  }
  return count > (a.length / 4) * 0.012
}

async function frameOf(video: HTMLVideoElement) {
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return null
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight))
  canvas.width = Math.round(video.videoWidth * scale)
  canvas.height = Math.round(video.videoHeight * scale)
  const context = canvas.getContext('2d')
  if (!context) return null
  context.drawImage(video, 0, 0, canvas.width, canvas.height)
  return new Promise<Blob | null>(resolve => canvas.toBlob(resolve))
}

export function ScoreScreenCapture({ busy, onRead }: {
  busy: boolean
  onRead: (images: Blob[]) => Promise<void>
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'sharing'>('idle')
  const [reading, setReading] = useState(false)
  const [collecting, setCollecting] = useState(false)
  const [frames, setFrames] = useState<Blob[]>([])
  const [error, setError] = useState('')

  useEffect(() => () => {
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
  }, [])

  function stopSharing() {
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    setCollecting(false)
    setPhase('idle')
    setError('')
  }

  async function startSharing() {
    setError('')
    setPhase('connecting')
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'window' },
        audio: false,
      })
      const video = videoRef.current
      if (!video) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      streamRef.current = stream
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        if (streamRef.current === stream) stopSharing()
      }, { once: true })
      video.srcObject = stream
      setPhase('sharing')
    } catch (err) {
      if (!videoRef.current) return
      stopSharing()
      setError(err instanceof DOMException && err.name === 'NotAllowedError'
        ? '창 공유가 허용되지 않았어요. 다시 연결하거나 스크린샷을 골라주세요.'
        : '게임 창을 연결하지 못했어요. 스크린샷을 골라 읽을 수 있어요.')
    }
  }

  async function readFrame() {
    const video = videoRef.current
    const stream = streamRef.current
    if (!video || !stream) return
    setError('')
    setReading(true)
    try {
      const image = await frameOf(video)
      if (!image) throw new Error('Empty frame')
      if (streamRef.current === stream) await onRead([image])
    } catch {
      setError('미리보기에 순위표가 보이면 다시 눌러주세요.')
    } finally {
      setReading(false)
    }
  }

  // 연속 캡처는 로컬에만 모은다. 스크롤 중에는 멈추고 같은 구간을 지나도 한 번만 담는다.
  useEffect(() => {
    const video = videoRef.current
    if (!collecting || !video) return
    const canvas = document.createElement('canvas')
    canvas.width = 192
    canvas.height = 144
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) {
      setCollecting(false)
      setError('연속 캡처를 시작할 수 없어요.')
      return
    }
    const captured: Uint8ClampedArray[] = []
    let previous: Uint8ClampedArray | undefined
    let stable = 0
    let saving = false
    let active = true
    const timer = window.setInterval(async () => {
      if (saving || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
      try {
        const w = video.videoWidth
        const h = video.videoHeight
        ctx.drawImage(video, w * 0.55, h * 0.24, w * 0.35, h * 0.48, 0, 0, canvas.width, canvas.height)
        const sample = ctx.getImageData(0, 0, canvas.width, canvas.height).data
        stable = previous && !changed(previous, sample) ? stable + 1 : 0
        previous = sample
        if (stable < 2 || captured.some(prior => !changed(prior, sample))) return
        saving = true
        const frame = await frameOf(video)
        if (!active || !frame) return
        captured.push(sample)
        setFrames(prev => [...prev, frame])
        if (captured.length >= MAX_FRAMES) setCollecting(false)
      } catch {
        setError('연속 캡처가 멈췄어요. 모은 화면은 아래에서 읽을 수 있어요.')
        setCollecting(false)
      } finally {
        saving = false
      }
    }, 350)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [collecting])

  if (!navigator.mediaDevices?.getDisplayMedia) return null

  return (
    <div className="ocr-screen">
      <div className="row ocr-screen-actions">
        {collecting || frames.length > 0 ? (
          <>
            <button type="button" className="primary" disabled={busy || !frames.length} onClick={() => {
              setCollecting(false)
              void onRead(frames)
              setFrames([])
            }}>{frames.length}장 읽기</button>
            <button type="button" onClick={() => { setCollecting(false); setFrames([]) }}>캡처 취소</button>
          </>
        ) : phase === 'sharing' ? (
          <>
            <button type="button" className="primary" disabled={busy || reading} onClick={() => void readFrame()}>현재 화면 읽기</button>
            <button type="button" disabled={busy || reading} onClick={() => { setError(''); setCollecting(true) }}>연속 캡처</button>
          </>
        ) : (
          <button type="button" disabled={busy || phase === 'connecting'} onClick={() => void startSharing()}>
            {phase === 'connecting' ? '공유할 창 선택 중…' : '게임 창 공유'}
          </button>
        )}
        {phase === 'sharing' && <button type="button" onClick={stopSharing}>공유 끄기</button>}
      </div>
      <video ref={videoRef} autoPlay muted playsInline hidden={phase !== 'sharing'} aria-label="공유 중인 창 미리보기" />
      <p className="muted" role="status">
        {collecting ? `목록을 내리면서 한 화면씩 1초간 멈추세요. 최대 ${MAX_FRAMES}장을 모아 읽기 버튼으로 전송합니다.`
          : frames.length ? `캡처한 ${frames.length}장이 대기 중입니다.`
          : phase === 'sharing' ? '여러 화면을 모으려면 연속 캡처를 시작하세요.'
          : 'PC에서는 게임 창을 공유해 순위표를 읽을 수 있어요.'}
      </p>
      {error && <p className="ocr-error" role="status">{error}</p>}
    </div>
  )
}
