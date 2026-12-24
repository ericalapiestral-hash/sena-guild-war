import { useEffect, useLayoutEffect, useState } from 'react'
import { navigate, useRoute } from './router'
import { Icon } from './components/Icon'
import { Modal } from './components/Modal'
import { RecordCalendar, RecordTrends } from './pages/Records'
import { ErrorBoundary } from './components/ErrorBoundary'
import { HomePage } from './pages/Home'
import { CutlinesPage } from './pages/Cutlines'
import { CountersPage } from './pages/Counters'
import { HeroesPage } from './pages/Heroes'
import { StatsPage } from './pages/Stats'
import { MembersPage } from './pages/Members'
import { SettingsPage } from './pages/Settings'
import { WarDefensePage } from './pages/WarDefense'
import { WarAttackPage } from './pages/WarAttack'
import { isAdmin } from './auth'
import { MemberLoginPage } from './pages/MemberLogin'
import { clearSession, isLoggedIn, isStaff, logoutAll, onAuthLost, onRoleChange } from './session'
import { clearSaveError, useGuildName, useSaveError } from './store'

interface MenuItem {
  route: string
  label: string
  icon: string
  admin?: boolean
  /** 운영진(길드마스터·부길드마스터)에게만 보이는 메뉴 */
  staff?: boolean
}

const MENU: MenuItem[] = [
  { route: 'home', label: '홈', icon: 'home' },
  { route: 'counters', label: '카운터덱', icon: 'target' },
  { route: 'heroes', label: '영웅 · 덱', icon: 'shield' },
  { route: 'warattack', label: '길드전 공격', icon: 'target' },
  { route: 'wardefense', label: '길드전 방어', icon: 'shield' },
  // 점수 기록은 운영진만 본다. 워커가 이 메뉴들이 쓰는 칸을 아예 안 내려보내므로
  // 메뉴를 감추지 않으면 빈 화면만 보게 된다.
  { route: 'siege', label: '공성전', icon: 'siege', staff: true },
  { route: 'destroyer', label: '파괴신', icon: 'destroyer', staff: true },
  { route: 'records', label: '월간 기록', icon: 'calendar', staff: true },
  { route: 'trends', label: '점수 추이', icon: 'chart', staff: true },
  { route: 'cutlines', label: '커트라인', icon: 'cutline', staff: true },
  { route: 'members', label: '길드원', icon: 'users', admin: true },
  { route: 'settings', label: '데이터', icon: 'data', admin: true },
]

const ROUTES = MENU.map((item) => item.route)
const STAFF_NAV = [
  { route: 'home', label: '홈', icon: 'home' },
  { route: 'siege', label: '집계표', icon: 'siege' },
  MENU.find((item) => item.route === 'records')!,
  MENU.find((item) => item.route === 'trends')!,
]
const MEMBER_NAV = MENU.filter((item) => ['home', 'counters', 'heroes', 'wardefense'].includes(item.route))

const THEME_KEY = 'sena-guild-war:appearance'

function useAppearance(): [boolean, () => void] {
  const [light, setLight] = useState(() => {
    try { return localStorage.getItem(THEME_KEY) === 'light' } catch { return false }
  })

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = light ? 'light' : 'ocean'
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', light ? '#edf2f7' : '#08090d')
  }, [light])

  function toggle() {
    setLight(!light)
    try { localStorage.setItem(THEME_KEY, light ? 'dark' : 'light') } catch { /* 현재 화면에만 적용 */ }
  }

  return [light, toggle]
}

export default function App() {
  const route = useRoute()
  const base = route.split(/[/?]/)[0]
  const params = new URLSearchParams(route.split('?')[1])
  const [sheet, setSheet] = useState(false)
  // 권한은 길드원 로그인에서만 온다. 로그인·로그아웃 둘 다 새로고침을 타므로
  // 상태로 들고 있을 이유가 없다.
  const admin = isAdmin()
  const [light, toggleTheme] = useAppearance()
  const guildName = useGuildName()

  // 브라우저 탭 제목 — index.html에 박힌 기본 제목을 길드 이름으로 덮는다
  useEffect(() => { document.title = `${guildName} · 세나 리버스 길드` }, [guildName])

  // 워커가 로그인을 요구하면 화면 전체를 로그인으로 돌린다.
  // 검사를 안 켠 동안은 이 알림이 오지 않으므로 아무 일도 일어나지 않는다.
  const [authLost, setAuthLost] = useState<'login' | 'gone' | null>(null)
  useEffect(() => onAuthLost(setAuthLost), [])
  // 워커가 '너 이제 관리자야'라고 알려주면 메뉴를 다시 그린다 — 재로그인 없이
  const [, bumpRole] = useState(0)
  useEffect(() => onRoleChange(() => bumpRole((v) => v + 1)), [])

  // 운영진이 아니면 점수 기록과 운영 메뉴를 아예 안 그린다
  const staff = isStaff()
  const visible = MENU.filter((m) => (!m.admin || admin) && (!m.staff || staff))
  const primary = staff ? STAFF_NAV : MEMBER_NAV
  const desktop = staff ? [...STAFF_NAV, MENU.find((item) => item.route === 'counters')!] : MEMBER_NAV
  const active = base === 'destroyer' ? 'siege' : base

  function menuLinks(items: MenuItem[]) {
    return items.map((item) => (
      <button key={item.route} type="button" aria-current={active === item.route ? 'page' : undefined}
        onClick={() => navigate(item.route)}>
        <Icon name={item.icon} className="ic" />
        {item.label}
      </button>
    ))
  }

  // 페이지를 옮기면 맨 위에서 시작 — 긴 목록을 보다 이동했을 때 중간에 떨어지지 않게
  useEffect(() => {
    window.scrollTo(0, 0)
    setSheet(false)
  }, [base])

  /**
   * 로그아웃은 '이 브라우저에 아무것도 안 남는다'는 뜻이어야 한다.
   * 예전엔 관리자 UI 플래그만 지워서, 30일짜리 로그인 토큰과 마지막으로 받은
   * 길드 데이터 사본(닉네임·점수·운영진 메모)이 그대로 남았다. 공용 PC 에서
   * 탭만 닫고 자리를 뜨면 다음 사람이 그대로 그 사람 계정이 됐다.
   */
  function doLogout() {
    clearSession()      // 토큰 · 이름 · 권한 플래그 · 워커 비번 · 공유 데이터 사본
    location.hash = '#/home'
    location.reload()   // 메모리에 남은 상태까지 확실히 턴다
  }

  /**
   * 모든 기기에서 로그아웃.
   * 위 로그아웃은 이 브라우저만 지운다 — 토큰은 서버에 상태가 없는 30일짜리라, 잃어버린
   * 폰이나 공용 PC 에 남은 로그인은 그대로 살아 있었다. 워커가 세션 버전을 올려 전부 끊는다.
   */
  async function doLogoutAll() {
    if (!confirm('이 계정으로 로그인해 둔 모든 기기(폰·PC)에서 로그아웃합니다. 할까요?')) return
    try {
      await logoutAll()
    } catch (e) {
      // ★ 조용히 넘어가면 안 된다 — 다른 기기의 로그인이 그대로 살아 있는데 끊긴 줄 알게 된다.
      //   이 브라우저는 logoutAll 의 finally 가 지운다.
      alert(`다른 기기에서는 로그아웃하지 못했어요: ${e instanceof Error ? e.message : String(e)}\n`
        + '이 기기에서만 로그아웃됐습니다. 다시 로그인한 뒤 한 번 더 시도하거나, 관리자에게 강제 로그아웃을 부탁하세요.')
    }
    location.hash = '#/home'
    location.reload()
  }

  // 로그인이 풀리면 사이트 전체를 가린다 — 읽기도 막는 게 목적이라 화면부터 덮는다.
  //
  // ★ 토큰이 없으면 워커 응답을 기다리지 않고 그 자리에서 막는다(fail-closed).
  //   authLost 만 보던 때는 401 이 도착할 때까지 사이트가 그대로 그려졌고,
  //   워커에 아예 못 닿으면(pull 의 catch 가 오프라인으로 삼킨다) 401 이 영영
  //   안 와서 문이 열린 채로 남았다. 워커를 못 믿는 상황일수록 닫혀 있어야 한다.
  if (authLost || !isLoggedIn()) {
    return <MemberLoginPage reason={authLost ?? 'login'} onDone={() => { setAuthLost(null); location.reload() }} />
  }

  return (
    <>
      <SaveErrorBanner />
      <header className="guild-header">
        <button className="guild-brand" onClick={() => navigate('home')} aria-label={`${guildName} 홈`}>
          <Icon name="crest" className="ic" />
          <span>{guildName}</span>
        </button>
        <nav className="guild-nav" aria-label="주 메뉴">{menuLinks(desktop)}</nav>
        <div className="guild-account">
          <span>{staff ? '운영진' : '길드원'}</span>
          <button className="guild-menu-button" aria-label="더보기" aria-haspopup="dialog" onClick={() => setSheet(true)}>
            <Icon name="menu" className="ic" />
          </button>
        </div>
      </header>

      <main id="page-content">
        <ErrorBoundary key={base}>
          <div className="page" key={route}>
            {base === 'home' && <HomePage staff={staff} />}
            {base === 'counters' && <CountersPage initialEntry={params.get('deck')} />}
            {base === 'heroes' && <HeroesPage />}
            {base === 'siege' && staff && (
              <StatsPage kind="siege" roundId={params.get('round')} initialWeek={params.get('view') === 'week'} initialDay={params.get('day')} />
            )}
            {base === 'destroyer' && staff && <StatsPage kind="destroyer" roundId={params.get('round')} />}
            {base === 'records' && staff && <RecordCalendar />}
            {base === 'trends' && staff && <RecordTrends />}
            {base === 'cutlines' && staff && <CutlinesPage />}
            {base === 'wardefense' && <WarDefensePage />}
            {base === 'warattack' && <WarAttackPage />}
            {base === 'members' && admin && <MembersPage />}
            {base === 'settings' && admin && <SettingsPage />}
            {(!ROUTES.includes(base) || !visible.some((item) => item.route === base)) && <HomePage staff={staff} />}
          </div>
        </ErrorBoundary>
      </main>

      <nav className="guild-dock" aria-label="모바일 메뉴">
        {menuLinks(primary)}
        <button type="button" aria-haspopup="dialog" onClick={() => setSheet(true)}>
          <Icon name="menu" className="ic" />더보기
        </button>
      </nav>

      {sheet && (
        <Modal title="더보기" onClose={() => setSheet(false)}>
          <nav className="guild-more" aria-label="전체 메뉴">
            {visible.map((item) => (
              <button key={item.route} className="sheet-item" aria-current={base === item.route ? 'page' : undefined}
                onClick={() => { navigate(item.route); setSheet(false) }}>
                <Icon name={item.icon} className="ic" />
                {item.label}
              </button>
            ))}
          </nav>
          <div className="guild-more-actions">
            <button className="sheet-item" onClick={toggleTheme}>
              <Icon name="theme" className="ic" />{light ? '오션 블루 · 블랙' : '밝은 화면'}
            </button>
            <button className="sheet-item" onClick={doLogout}><Icon name="lock" className="ic" />로그아웃</button>
            <button className="sheet-item" onClick={() => { setSheet(false); void doLogoutAll() }}>
              <Icon name="users" className="ic" />모든 기기에서 로그아웃
            </button>
          </div>
        </Modal>
      )}
    </>
  )
}

/**
 * 공유 저장소에 저장이 실패했을 때 띄우는 띠.
 *
 * 저장은 1.2초 몰아치기로 화면 뒤에서 일어난다. 예전엔 실패해도 아무 표시가 없어서
 * 저장된 줄 알고 화면을 닫았고, 그 입력이 그대로 사라졌다. (게다가 실패한 저장이
 * 로컬 rev 만 올려놔서 그 브라우저는 이후 공유 데이터를 영영 못 받았다 — store 의
 * push() 주석 참고)
 */
function SaveErrorBanner() {
  const err = useSaveError()
  if (!err) return null
  return (
    <div className="save-error" role="alert">
      <b>저장 안 됨</b> — {err}
      <button className="small" onClick={clearSaveError}>닫기</button>
    </div>
  )
}
