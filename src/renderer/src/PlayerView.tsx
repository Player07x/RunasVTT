import { useEffect, useRef, useState, type FormEvent } from "react"
import { ExternalLink, Hand, KeyRound, LoaderCircle, LocateFixed, Ruler, ScrollText, Volume2, VolumeX, X, ZoomIn, ZoomOut } from "lucide-react"
import type { SceneChildren } from "./document-store"
import { configurePlayerAssets, resolveAssetUrl } from "./api"
import { AudioEngine } from "./audio-engine"
import { DEFAULT_AUDIO_MIX, type AudioState } from "../../shared/audio"
import { FLOAT_COLORS, SceneView, type SceneTool } from "./canvas/SceneView"
import { useSceneKeyboard } from "./canvas/keyboard"
import { actionForKey, defaultKeyBindings, keyLabel, PAN_ACTIONS, type PanAction } from "../../shared/settings"
import type { PlayerProjection, PlayerRuler, PlayerWireMessage } from "../../shared/player"
import type { SceneData } from "../../shared/scene"
import type { WorldDocument } from "../../shared/world"

const BINDINGS = defaultKeyBindings()
const VOLUME_KEY = "runas-vtt.player-volume"
const CAMERA_LOCK_KEY = "runas-vtt.player-camera-lock"
/** Intervalo entre passos ao segurar uma tecla (abaixo do limite de 8 pedidos/s do servidor). */
const STEP_MS = 180

interface PlayerSeatIdentity { slotId: string; label: string }

function readVolume(): number {
  try { const value = Number(localStorage.getItem(VOLUME_KEY)); return Number.isFinite(value) && localStorage.getItem(VOLUME_KEY) !== null ? Math.min(1, Math.max(0, value)) : 0.8 } catch { return 0.8 }
}

function readCameraLock(): boolean {
  try { return localStorage.getItem(CAMERA_LOCK_KEY) === "1" } catch { return false }
}

const isPanAction = (action: string | null): action is PanAction => action !== null && action in PAN_ACTIONS

function documentOf(value: { id: string; type: WorldDocument["type"]; parentId: string | null; sort: number; data: unknown }): WorldDocument {
  // Timestamps are intentionally synthetic: they are not part of the wire
  // projection and the player renderer never persists these documents.
  return { ...value, createdAt: 0, updatedAt: 0 }
}

function childrenOf(projection: PlayerProjection): { scene: WorldDocument<SceneData> | null; children: SceneChildren | null } {
  if (!projection.scene) return { scene: null, children: null }
  const scene = documentOf({ id: projection.scene.id, type: "scene", parentId: null, sort: 0, data: projection.scene.data }) as WorldDocument<SceneData>
  const children: SceneChildren = { tokens: [], tiles: [], drawings: [], notes: [], walls: [], lights: [], sounds: [], regions: [] }
  for (const child of projection.children) {
    const document = documentOf(child)
    if (child.type === "token") children.tokens.push(document as unknown as SceneChildren["tokens"][number])
    else if (child.type === "tile") children.tiles.push(document as unknown as SceneChildren["tiles"][number])
    else if (child.type === "drawing") children.drawings.push(document as unknown as SceneChildren["drawings"][number])
    else children.notes.push(document as unknown as SceneChildren["notes"][number])
  }
  return { scene, children }
}

/**
 * Página dos jogadores. A câmera é de cada espectador: ela só muda quando o
 * mestre usa "Puxar a câmera". A régua do espectador fica só na tela dele.
 */
export function PlayerView() {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<SceneView | null>(null)
  const projection = useRef<PlayerProjection>({ scene: null, children: [], assets: [], vision: null, regions: [] })
  const ruler = useRef<PlayerRuler | null>(null)
  const pendingCamera = useRef<{ center: { x: number; y: number }; zoom: number | null } | null>(null)
  const pendingFloats = useRef<{ tokenId: string; text: string; color: number }[]>([])
  const [connected, setConnected] = useState(false)
  const [ready, setReady] = useState(false)
  const [revision, setRevision] = useState(0)
  const [tool, setTool] = useState<SceneTool>("select")
  const audio = useRef<AudioState | null>(null)
  const engine = useRef<AudioEngine | null>(null)
  // Navegadores só tocam som depois de um clique; a janela local do VTT (Electron) já pode.
  const [soundOn, setSoundOn] = useState(false)
  const [blocked, setBlocked] = useState(false)
  const [volume, setVolume] = useState(readVolume)
  const [playingCount, setPlayingCount] = useState(0)
  const socket = useRef<WebSocket | null>(null)
  const [moves, setMoves] = useState(false)
  const [notice, setNotice] = useState("")
  const transmissionKey = new URLSearchParams(location.search).get("k")
  const [seat, setSeat] = useState<PlayerSeatIdentity | null>(null)
  const [lobbyOpen, setLobbyOpen] = useState(Boolean(transmissionKey))
  const [lobbyCode, setLobbyCode] = useState("")
  const [joining, setJoining] = useState(false)
  const [joinError, setJoinError] = useState("")
  const [toolsOpen, setToolsOpen] = useState(false)
  // Guardado à parte do `toolsOpen`: fechar o painel não recarrega a ficha nem perde o que foi digitado.
  const [toolsUrl, setToolsUrl] = useState<string | null>(null)
  const pendingRejects = useRef<{ tokenId: string; reason: string }[]>([])
  // Câmera travada no token do assento: ela segue o token, e as teclas de direção andam com ele.
  const [cameraLock, setCameraLock] = useState(readCameraLock)
  const ownTokenId = useRef<string | null>(null)
  const walk = useRef<{ tokenId: string; target: { x: number; y: number } } | null>(null)
  const walkKeys = useRef(new Set<PanAction>())
  const walkTimer = useRef<number | null>(null)
  const followed = useRef<{ x: number; y: number } | null>(null)
  const lastStep = useRef(0)

  useEffect(() => {
    const key = transmissionKey
    if (!key) return
    configurePlayerAssets(`${location.origin}/assets/`, key)
    let disposed = false
    void fetch(`/seat?k=${encodeURIComponent(key)}`, { credentials: "same-origin", cache: "no-store" }).then(async (response) => {
      if (disposed) return
      if (!response.ok) return
      const body = await response.json() as { seat?: PlayerSeatIdentity }
      if (body.seat) { setSeat(body.seat); setLobbyOpen(false) }
    }).catch(() => undefined)
    const wsUrl = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/socket?k=${encodeURIComponent(key)}`
    const ws = new WebSocket(wsUrl)
    socket.current = ws
    ws.onopen = () => { if (!disposed) setConnected(true) }
    ws.onclose = () => { if (!disposed) setConnected(false) }
    ws.onerror = () => { if (!disposed) setConnected(false) }
    ws.onmessage = (event) => {
      let message: PlayerWireMessage
      try { message = JSON.parse(String(event.data)) as PlayerWireMessage } catch { return }
      if (message.type === "snapshot") { projection.current = message.projection; ruler.current = message.ruler; audio.current = message.audio; setMoves(message.moves) }
      else if (message.type === "moves") setMoves(message.moves)
      else if (message.type === "move-result") { if (!message.ok) pendingRejects.current.push({ tokenId: message.tokenId, reason: message.reason ?? "Movimento recusado." }) }
      else if (message.type === "audio") audio.current = message.audio
      else if (message.type === "ruler") ruler.current = message.ruler
      else if (message.type === "camera") pendingCamera.current = { center: message.center, zoom: message.zoom }
      else if (message.type === "float") pendingFloats.current.push({ tokenId: message.tokenId, text: message.text, color: FLOAT_COLORS[message.kind] ?? FLOAT_COLORS.info })
      else return
      setRevision((value) => value + 1)
    }
    return () => { disposed = true; socket.current = null; ws.close() }
  }, [transmissionKey])

  async function joinSeat(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!transmissionKey || !lobbyCode.trim()) return
    setJoining(true)
    setJoinError("")
    try {
      const response = await fetch(`/seat/join?k=${encodeURIComponent(transmissionKey)}`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: lobbyCode.trim() }) })
      const body = await response.json().catch(() => ({})) as { seat?: PlayerSeatIdentity; error?: string }
      if (!response.ok || !body.seat) { setJoinError(body.error ?? "Não foi possível entrar com esse código."); return }
      // O cookie só é aplicado ao próximo upgrade; recarregar reconecta a Vista
      // já identificada e preserva a transmissão em outra aba se necessário.
      location.reload()
    } catch {
      setJoinError("Não foi possível alcançar o servidor da mesa.")
    } finally { setJoining(false) }
  }

  /**
   * O Tools é servido na mesma origem (ADR 0020), então ele abre dentro da
   * própria Vista, sobre o mapa. Uma aba separada tirava o jogador da mesa e,
   * no celular, obrigava a alternar de janela a cada consulta à ficha.
   */
  function openTools(): void {
    if (!transmissionKey || !seat) return
    setToolsUrl((current) => current ?? `/tools/?k=${encodeURIComponent(transmissionKey)}`)
    setToolsOpen(true)
  }

  useEffect(() => {
    const element = host.current
    if (!element) return
    let disposed = false
    void SceneView.create(element, {
      onSelectionChange: () => undefined,
      onPut: () => undefined,
      onRemove: () => undefined,
      onOpenNote: () => undefined,
      // O VTT confere o pedido (Jogador, paredes, mapa) e devolve a cena atualizada, ou a recusa.
      onMove: (tokenId, position) => { socket.current?.send(JSON.stringify({ type: "move", tokenId, x: position.x, y: position.y })) },
    }, { editable: false }).then((created) => {
      if (disposed) { created.destroy(); return }
      view.current = created
      setReady(true)
    })
    return () => { disposed = true; view.current?.destroy(); view.current = null }
  }, [])

  useEffect(() => {
    const current = view.current
    if (!ready || !current) return
    const { scene, children } = childrenOf(projection.current)
    current.setScene(scene, children)
    current.setVision(projection.current.vision)
    current.setPlayerRegions(projection.current.regions ?? [])
    current.setRemoteRuler(ruler.current)
    if (pendingCamera.current) { current.setCamera(pendingCamera.current.center, pendingCamera.current.zoom); pendingCamera.current = null }
    for (const float of pendingFloats.current.splice(0)) current.floatText(float.tokenId, float.text, float.color)
    for (const reject of pendingRejects.current.splice(0)) {
      if (walk.current?.tokenId === reject.tokenId) walk.current = null
      current.revertToken(reject.tokenId)
      setNotice(reject.reason)
    }
    ownTokenId.current = seat ? projection.current.children.find((child) => {
      const data = child.data as { disposition?: string; playerSlotId?: string }
      return child.type === "token" && data.disposition === "player" && data.playerSlotId === seat.slotId
    })?.id ?? null : null
    const pending = walk.current
    if (pending) {
      const saved = current.tokenPosition(pending.tokenId)
      if (!saved) walk.current = null
      else if (saved.x === pending.target.x && saved.y === pending.target.y) { if (walkKeys.current.size === 0) walk.current = null }
      // Passo ainda sem resposta: a cena nova não puxa o token de volta.
      else current.placeToken(pending.tokenId, pending.target)
    }
    if (cameraLock) followOwnToken()
    engine.current?.apply(audio.current)
    setPlayingCount(audio.current?.sounds.length ?? 0)
  }, [ready, revision])

  /** Centraliza a câmera no token do assento quando ele muda de lugar. */
  function followOwnToken(force = false): void {
    const current = view.current
    const id = ownTokenId.current
    if (!current || !id) return
    const position = walk.current?.tokenId === id ? walk.current.target : current.tokenPosition(id)
    if (!position) return
    if (!force && followed.current && followed.current.x === position.x && followed.current.y === position.y) return
    followed.current = position
    current.setCamera(position)
  }

  function walkStep(): void {
    const current = view.current
    const id = ownTokenId.current
    let x = 0
    let y = 0
    for (const action of walkKeys.current) { x += PAN_ACTIONS[action][0]; y += PAN_ACTIONS[action][1] }
    if (!current || !id || (x === 0 && y === 0)) return
    // Toques rápidos não passam do limite do servidor; segurar a tecla anda a cada STEP_MS.
    const now = performance.now()
    if (now - lastStep.current < STEP_MS - 20) return
    const from = walk.current?.tokenId === id ? walk.current.target : null
    const next = current.stepToken(id, Math.sign(x), Math.sign(y), from)
    if (!next) return
    lastStep.current = now
    walk.current = { tokenId: id, target: next }
    followOwnToken()
  }

  function stopWalking(): void {
    walkKeys.current.clear()
    if (walkTimer.current !== null) { window.clearInterval(walkTimer.current); walkTimer.current = null }
  }

  useEffect(() => {
    try { localStorage.setItem(CAMERA_LOCK_KEY, cameraLock ? "1" : "0") } catch { /* preferência opcional */ }
    if (cameraLock) { view.current?.setPanDirection({ x: 0, y: 0 }); followOwnToken(true) }
    else stopWalking()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraLock, ready])
  useEffect(() => {
    window.addEventListener("blur", stopWalking)
    return () => { window.removeEventListener("blur", stopWalking); stopWalking() }
  }, [])

  // Um só volume na página (o mestre já equilibra música, ambiente e efeitos).
  useEffect(() => {
    const created = new AudioEngine(resolveAssetUrl, { ...DEFAULT_AUDIO_MIX, master: readVolume(), music: 1, ambient: 1, effects: 1 }, false)
    created.onBlocked = () => setBlocked(true)
    engine.current = created
    return () => { created.destroy(); engine.current = null }
  }, [])
  useEffect(() => {
    engine.current?.setMix({ master: soundOn ? volume : 0, music: 1, ambient: 1, effects: 1 })
    try { localStorage.setItem(VOLUME_KEY, String(volume)) } catch { /* preferência opcional */ }
  }, [volume, soundOn])

  function enableSound() {
    setSoundOn(true)
    setBlocked(false)
    engine.current?.unlock()
    engine.current?.apply(audio.current)
  }

  useEffect(() => { view.current?.setTool(tool) }, [tool, ready])
  // Só tokens "Jogador", e só enquanto o mestre permitir.
  useEffect(() => {
    view.current?.setMovable((document) => {
      const data = document.data as { disposition?: string; playerSlotId?: string }
      return moves && Boolean(seat) && document.type === "token" && data.disposition === "player" && data.playerSlotId === seat?.slotId
    })
  }, [moves, ready, seat])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(""), 3500)
    return () => window.clearTimeout(timer)
  }, [notice])

  const keyboard = useSceneKeyboard(view, BINDINGS, (action) => {
    if (action === "toolRuler") setTool("ruler")
    else if (action === "toolSelect" || action === "cancel") setTool("select")
  }, false)
  useEffect(() => {
    // Com a câmera travada, as teclas de direção (WASD e setas) andam com o token do assento.
    const walking = (event: KeyboardEvent) => {
      if (!cameraLock || event.ctrlKey || event.metaKey || event.altKey) return null
      if ((event.target as HTMLElement | null)?.closest?.("input, select, textarea")) return null
      const action = actionForKey(BINDINGS, event.code)
      return isPanAction(action) ? action : null
    }
    const down = (event: KeyboardEvent) => {
      const action = walking(event)
      if (!action) { keyboard.onKeyDown(event); return }
      event.preventDefault()
      if (event.repeat || walkKeys.current.has(action)) return
      walkKeys.current.add(action)
      if (walkTimer.current === null) { walkStep(); walkTimer.current = window.setInterval(walkStep, STEP_MS) }
    }
    const up = (event: KeyboardEvent) => {
      const action = walking(event)
      if (!action) { keyboard.onKeyUp(event); return }
      walkKeys.current.delete(action)
      if (walkKeys.current.size === 0) stopWalking()
    }
    window.addEventListener("keydown", down)
    window.addEventListener("keyup", up)
    return () => { window.removeEventListener("keydown", down); window.removeEventListener("keyup", up) }
  })

  const shortcut = (action: "toolSelect" | "toolRuler") => BINDINGS[action].map(keyLabel).join(" / ")

  return <main className="player-page" aria-label="Vista dos Jogadores">
    <div ref={host} className="player-host" />
    {connected && <nav className="player-tools" aria-label="Ferramentas do espectador">
      <button className={tool === "select" ? "active" : ""} title={`Mover o mapa (${shortcut("toolSelect")})`} aria-label="Mover o mapa" onClick={() => setTool("select")}><Hand size={17} /></button>
      <button className={tool === "ruler" ? "active" : ""} title={`Régua, só na sua tela (${shortcut("toolRuler")})`} aria-label="Régua" onClick={() => setTool("ruler")}><Ruler size={17} /></button>
      <span className="player-tools-divider" aria-hidden="true" />
      <button title="Aproximar (ou afaste dois dedos na tela)" aria-label="Aproximar" onClick={() => view.current?.zoomBy(1.25)}><ZoomIn size={17} /></button>
      <button title="Afastar (ou aproxime dois dedos na tela)" aria-label="Afastar" onClick={() => view.current?.zoomBy(0.8)}><ZoomOut size={17} /></button>
      {seat && <button className={cameraLock ? "active" : ""} title={cameraLock ? "Câmera travada no seu token: WASD ou setas andam com ele (clique para destravar)" : "Travar a câmera no seu token (WASD ou setas passam a andar com ele)"} aria-label="Travar a câmera no meu token" aria-pressed={cameraLock} onClick={() => setCameraLock((value) => !value)}><LocateFixed size={17} /></button>}
      {seat && <><span className="player-tools-divider" aria-hidden="true" /><button className={toolsOpen ? "active" : ""} title="Abrir a ficha (Runas Tools)" aria-label="Abrir a ficha" aria-expanded={toolsOpen} onClick={() => toolsOpen ? setToolsOpen(false) : openTools()}><ScrollText size={17} /></button></>}
    </nav>}
    {connected && <div className="player-audio">
      {soundOn
        ? <><button className="icon-button" title="Silenciar" aria-label="Silenciar" onClick={() => setSoundOn(false)}><Volume2 size={16} /></button><input type="range" min={0} max={1} step={0.05} value={volume} aria-label="Volume" onChange={(event) => setVolume(Number(event.target.value))} /></>
        : <button className={`sound-button ${playingCount > 0 || blocked ? "attention" : ""}`} onClick={enableSound}><VolumeX size={16} /> Ativar som{playingCount > 0 ? ` (${playingCount} tocando)` : ""}</button>}
    </div>}
    {notice && <div className="player-notice" role="status">{notice}</div>}
    {!connected && <div className="player-status">Aguardando a transmissão…</div>}
    {lobbyOpen && <div className="player-lobby"><div className="player-lobby-card"><KeyRound size={26} className="player-lobby-icon" /><h1>Entrar como jogador</h1><p>Insira o código que o mestre entregou para liberar o Runas Tools e vincular sua ficha à mesa.</p><form onSubmit={(event) => void joinSeat(event)}><label><span>Código do jogador</span><input autoFocus value={lobbyCode} onChange={(event) => setLobbyCode(event.target.value.toUpperCase())} placeholder="ABCD-EFGH" autoComplete="one-time-code" maxLength={32} /></label><button className="primary" type="submit" disabled={joining || !lobbyCode.trim()}>{joining ? <><LoaderCircle size={15} className="spin" /> Entrando…</> : <><KeyRound size={15} /> Entrar na mesa</>}</button></form>{joinError && <div className="player-lobby-error" role="alert">{joinError}</div>}<button className="ghost" onClick={() => setLobbyOpen(false)}>Continuar como espectador</button></div></div>}
    {seat && <div className="player-seat-badge"><span>Você está como <strong>{seat.label}</strong></span><button className="ghost small" onClick={openTools}><ScrollText size={13} /> Abrir a ficha</button></div>}
    {toolsUrl && <aside className={`player-tools-panel ${toolsOpen ? "open" : ""}`} aria-label="Runas Tools" aria-hidden={!toolsOpen}>
      <header>
        <strong><ScrollText size={14} /> Runas Tools</strong>
        <a href={toolsUrl} target="_blank" rel="noopener noreferrer" title="Abrir em outra aba"><ExternalLink size={14} /></a>
        <button title="Fechar" aria-label="Fechar o Runas Tools" onClick={() => setToolsOpen(false)}><X size={16} /></button>
      </header>
      <iframe src={toolsUrl} title="Runas Tools" />
    </aside>}
  </main>
}
