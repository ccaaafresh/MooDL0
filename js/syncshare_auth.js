(function (global) {
    const BASE_URL = 'https://syncshare.ru/api/';
    const SESSION_KEY = 'moodl0SyncShareSession';
    const REFRESH_MARGIN_SECONDS = 30;
    let pendingChange = Promise.resolve();
    let refreshing = null;

    function changeSession(task) {
        const result = pendingChange.then(task);
        pendingChange = result.catch(() => {});
        return result;
    }

    async function readSession() {
        const { [SESSION_KEY]: session } = await chrome.storage.local.get(SESSION_KEY);
        return session?.access && session?.refresh ? session : null;
    }

    function tokenExpiry(token) {
        try {
            const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            const { expire_at, exp } = JSON.parse(atob(payload));
            return Number(expire_at ?? exp) || Infinity;
        } catch (_) {
            return Infinity;
        }
    }

    async function accountRequest(path, body) {
        return fetch(BASE_URL + 'v3/user/token/' + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
            signal: AbortSignal.timeout(10000)
        });
    }

    async function saveTokenPair(response, previousRefresh = '') {
        const { access, refresh = previousRefresh } = await response.json();
        if (typeof access !== 'string' || !access || typeof refresh !== 'string' || !refresh) {
            throw new Error('Invalid SyncShare token response');
        }
        await chrome.storage.local.set({ [SESSION_KEY]: { access, refresh } });
        return access;
    }

    function login(username, password) {
        if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
            return { status: 'invalid' };
        }
        return changeSession(async () => {
            let response;
            try {
                response = await accountRequest('', { username: username.trim(), password });
            } catch (error) {
                return { status: error?.name === 'TimeoutError' ? 'timeout' : 'network' };
            }
            if ([400, 401, 403].includes(response.status)) return { status: 'invalid' };
            if (response.status === 429) return { status: 'limited' };
            if (!response.ok) return { status: 'http-error', code: response.status };
            try {
                await saveTokenPair(response);
            } catch (error) {
                return { status: error instanceof SyntaxError ? 'invalid-response' : 'session-error' };
            }
            return { status: 'connected' };
        });
    }

    function logout() {
        return changeSession(async () => {
            const session = await readSession();
            await chrome.storage.local.remove(SESSION_KEY);
            if (session) {
                await accountRequest('blacklist/', { refresh: session.refresh }).catch(() => {});
            }
            return { status: 'disconnected' };
        });
    }

    function refreshAccessToken(rejectedToken) {
        if (refreshing?.token === rejectedToken) return refreshing.result;
        const result = changeSession(async () => {
            const session = await readSession();
            if (!session) return null;
            if (session.access !== rejectedToken) return session.access;

            const response = await accountRequest('refresh/', { refresh: session.refresh });
            if ([400, 401, 403].includes(response.status)) {
                await chrome.storage.local.remove(SESSION_KEY);
                return null;
            }
            if (!response.ok) return null;
            return saveTokenPair(response, session.refresh);
        }).catch(() => null).finally(() => {
            if (refreshing?.result === result) refreshing = null;
        });
        refreshing = { token: rejectedToken, result };
        return result;
    }

    async function getAccessToken() {
        await pendingChange;
        const session = await readSession();
        if (!session) return null;
        if (tokenExpiry(session.access) <= Date.now() / 1000 + REFRESH_MARGIN_SECONDS) {
            return refreshAccessToken(session.access);
        }
        return session.access;
    }

    async function fetchApi(url, options, fetchRequest) {
        const isQuizRequest = url.startsWith(BASE_URL + 'v2/quiz/');
        const token = options.headers?.['X-Api-Key'];
        if (isQuizRequest && !token) {
            return new Response(null, { status: 401 });
        }
        if (!token || !url.startsWith(BASE_URL)) {
            return fetchRequest(url, options);
        }

        const request = { ...options, redirect: 'error' };
        const response = await fetchRequest(url, request);
        if (!await isAuthRejected(response, isQuizRequest)) return response;
        const access = await refreshAccessToken(token);
        if (!access || access === token) return response;
        return fetchRequest(url, { ...request, headers: { ...request.headers, 'X-Api-Key': access } });
    }

    async function isAuthRejected(response, isQuizRequest) {
        if (response.status === 401) return true;
        if (!isQuizRequest || !response.ok || !response.headers.get('content-type')?.includes('application/json')) {
            return false;
        }
        // The v2 quiz API can report invalid authentication in a 200 response.
        const payload = await response.clone().json().catch(() => null);
        return payload?.result === 'Inavalid auth' || payload?.result === 'Invalid auth';
    }

    chrome.runtime.onMessage.addListener((message, sender, respond) => {
        if (message?.type !== 'MOODL0_SYNCSHARE_AUTH') return;
        const popupUrl = chrome.runtime.getURL('html/popup/popup_new.html');
        if (sender.id !== chrome.runtime.id || sender.url?.split('#')[0] !== popupUrl) return;

        async function handle() {
            switch (message.action) {
                case 'status':
                    await getAccessToken();
                    return { status: await readSession() ? 'connected' : 'disconnected' };
                case 'login':
                    return login(message.username, message.password);
                case 'logout':
                    return logout();
                default:
                    return { status: 'unavailable' };
            }
        }

        handle().then(respond, () => respond({ status: 'unavailable' }));
        return true;
    });

    global.Moodl0SyncShareAuth = { BASE_URL, getAccessToken, fetchApi };
})(globalThis);
