export function createApi() {
    let token = new URLSearchParams(location.hash.slice(1)).get('token');
    // Legacy token links remain supported; direct visits use the HttpOnly session cookie.
    if (token) {
        try {
            sessionStorage.setItem('agyQQToken', token);
        }
        catch { }
        history.replaceState(null, '', location.pathname);
    }
    else
        try {
            token = sessionStorage.getItem('agyQQToken');
        }
        catch { }
    function managementHeaders(json = false) { return { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}) }; }
    async function api(path, method = 'GET', body, signal) {
        const r = await fetch('/api/' + path, {
            method, headers: managementHeaders(body !== undefined),
            body: body === undefined ? undefined : JSON.stringify(body), signal,
        });
        const d = await r.json();
        if (!r.ok) throw Error(d.error || r.statusText);
        return d;
    }
    return { api, managementHeaders };
}
