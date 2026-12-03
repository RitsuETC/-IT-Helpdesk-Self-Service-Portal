function resolveApiUrl() {
  const configuredUrl = import.meta.env.VITE_API_URL?.trim()
  if (configuredUrl) {
    const parsedUrl = new URL(configuredUrl)
    const loopbackHosts = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'])
    const pageHost = typeof window !== 'undefined' ? window.location.hostname : ''
    if (import.meta.env.DEV && loopbackHosts.has(parsedUrl.hostname.toLowerCase()) && pageHost && !loopbackHosts.has(pageHost.toLowerCase())) {
      parsedUrl.hostname = pageHost
    }
    return parsedUrl.toString().replace(/\/+$/, '')
  }

  if (import.meta.env.DEV && typeof window !== 'undefined') {
    const host = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].includes(window.location.hostname)
      ? 'localhost'
      : window.location.hostname
    return `${window.location.protocol}//${host}:5000/api`
  }

  return '/api'
}

const API_URL = resolveApiUrl()

function notifyRequestFailure(path, error) {
  // Login handles its error inside the login modal, so it must not open this
  // application-wide popup as well.
  if (path === '/auth/login' || error.sessionExpired || typeof window === 'undefined') return

  window.dispatchEvent(new CustomEvent('helpdesk:api-error', {
    detail: { message: error.message || 'Permintaan ke server gagal diproses.' },
  }))
}

export async function api(path, { token, method = 'GET', body } = {}) {
  try {
    const response = await fetch(`${API_URL}${path}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) {
      const err = new Error(result.message || 'Permintaan gagal diproses')
      err.status = response.status
      // A token can expire while dashboard polling is active. Clear it once at
      // the API boundary so every page stops using the stale session.
      if (response.status === 401 && token) {
        localStorage.removeItem('helpdesk-session')
        window.dispatchEvent(new CustomEvent('helpdesk:session-expired'))
        err.sessionExpired = true
      }
      throw err
    }

    return result
  } catch (error) {
    const requestError = error instanceof Error
      ? error
      : new Error('Tidak dapat terhubung ke server. Silakan coba lagi.')
    notifyRequestFailure(path, requestError)
    throw requestError
  }
}
