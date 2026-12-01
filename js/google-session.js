// 구글 로그인 공용 모듈 — 사이트 전체가 토큰 하나를 함께 쓴다.
// 처음 한 번 동의하면 이후에는 조용히 갱신한다. (Google 스크립트가 없으면 조용히 실패한다)
(function (root) {
  const CLIENT_ID = '815518831853-jm9apbu6j94cndmvqpk28i879mor0v91.apps.googleusercontent.com';
  const SCOPES = [
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/calendar.events',
  ].join(' ');
  const EMAIL_KEY = 'cites-account-email';
  const PREFERRED_KEY = 'cites-account-preferred';
  const MARGIN = 60 * 1000;
  const CONSENT_REASONS = ['interaction_required', 'consent_required', 'login_required', 'immediate_failed'];
  let client = null;
  let token = '';
  let expiresAt = 0;
  let pending = null;
  let identityCache = null;

  const needSignin = (message, reason) => {
    const error = new Error(message || 'Google 계정 연결이 필요합니다.');
    error.code = 'NEED_SIGNIN';
    error.reason = reason || '';
    return error;
  };
  const available = () => Boolean(root.google && root.google.accounts && root.google.accounts.oauth2);
  const stored = key => { try { return localStorage.getItem(key) || ''; } catch { return ''; } };

  function init() {
    if (client || !available()) return client;
    client = root.google.accounts.oauth2.initTokenClient({ client_id: CLIENT_ID, scope: SCOPES, callback: () => {} });
    return client;
  }
  // 자식 iframe 이 부모의 토큰을 물려받고, 자식이 받은 토큰을 부모가 재사용한다.
  function frameParent() {
    try {
      if (root.parent !== root && root.parent.location.origin === root.location.origin) return root.parent.CitesGoogle || null;
    } catch { /* 다른 출처면 공유하지 않는다 */ }
    return null;
  }
  function adopt(info) {
    if (!info || !info.accessToken) return;
    token = info.accessToken;
    expiresAt = info.expiresAt || 0;
  }
  function peek() { return token ? { accessToken: token, expiresAt } : null; }

  function requestToken(prompt) {
    if (pending) return pending;
    const target = init();
    if (!target) return Promise.reject(needSignin('Google 로그인 도구를 불러오지 못했습니다. 네트워크를 확인한 뒤 새로고침해 주세요.', 'unavailable'));
    pending = new Promise((resolve, reject) => {
      target.callback = response => {
        pending = null;
        if (response && response.error) {
          const reason = response.error;
          const message = reason === 'access_denied' ? 'Google 계정 권한이 허용되지 않았습니다.'
            : CONSENT_REASONS.includes(reason) ? 'Google 계정으로 로그인해 주세요.'
            : 'Google 연결에 실패했습니다: ' + reason;
          reject(needSignin(message, reason));
          return;
        }
        const info = { accessToken: response.access_token, expiresAt: Date.now() + Math.max(0, Number(response.expires_in || 3600) - 60) * 1000 };
        adopt(info);
        const parent = frameParent();
        if (parent && parent.adopt) { try { parent.adopt(info); } catch { /* 공유 실패는 무시 */ } }
        resolve(peek());
      };
      target.error_callback = () => {
        pending = null;
        reject(needSignin('로그인 창이 닫혔거나 브라우저가 팝업을 막았습니다. 다시 시도해 주세요.', 'popup'));
      };
      const hint = stored(EMAIL_KEY);
      try { target.requestAccessToken(hint ? { prompt, hint } : { prompt }); }
      catch (error) { pending = null; reject(needSignin(error.message, 'unavailable')); }
    });
    return pending;
  }

  async function getToken({ silent = true } = {}) {
    if (token && Date.now() < expiresAt - MARGIN) return peek();
    const parent = frameParent();
    if (parent && parent.peek) {
      try {
        const shared = parent.peek();
        if (shared && Date.now() < shared.expiresAt - MARGIN) { adopt(shared); return peek(); }
      } catch { /* 공유 실패는 무시 */ }
    }
    try {
      return await requestToken('');
    } catch (error) {
      // 동의가 아직 없을 때만(interaction_required 등) 동의 화면을 한 번 띄운다.
      if (CONSENT_REASONS.includes(error.reason)) return requestToken('consent');
      throw error;
    }
  }

  // fetch 에 Authorization 을 붙이고, 만료(401)면 한 번 조용히 갱신해 다시 보낸다.
  async function api(url, options = {}) {
    const call = info => fetch(url, { ...options, headers: { ...(options.headers || {}), Authorization: 'Bearer ' + info.accessToken } });
    let response = await call(await getToken({ silent: true }));
    if (response.status === 401) {
      token = ''; expiresAt = 0;
      response = await call(await getToken({ silent: true }));
    }
    return response;
  }

  async function identity() {
    if (identityCache) return identityCache;
    const response = await api('https://www.googleapis.com/oauth2/v3/userinfo');
    if (!response.ok) throw new Error('계정을 확인하지 못했습니다.');
    const data = await response.json();
    if (!data.sub) throw new Error('계정 식별 정보가 없습니다.');
    identityCache = { sub: data.sub, email: data.email || '', name: data.name || '', picture: data.picture || '' };
    if (identityCache.email) { try { localStorage.setItem(EMAIL_KEY, identityCache.email); } catch { /* 저장 실패는 무시 */ } }
    return identityCache;
  }

  function signOut() {
    token = ''; expiresAt = 0; pending = null; identityCache = null;
    try { localStorage.removeItem(PREFERRED_KEY); localStorage.removeItem(EMAIL_KEY); } catch { /* 무시 */ }
  }

  root.CitesGoogle = {
    SCOPES,
    init,
    getToken,
    api,
    identity,
    peek,
    adopt,
    signOut,
    email: () => stored(EMAIL_KEY),
    preferred: () => stored(PREFERRED_KEY) === '1',
    remember: () => { try { localStorage.setItem(PREFERRED_KEY, '1'); } catch { /* 무시 */ } },
  };
})(window);
